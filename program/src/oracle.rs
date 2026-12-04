//! Pyth PriceUpdateV2 parsing and validation.
//!
//! Layout verified against pyth-solana-receiver-sdk 2.0.0
//! (`src/price_update.rs`) and against a live devnet account
//! (7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE, read 4 Dec 2026):
//!
//! offset  size  field
//! 0       8     Anchor discriminator 22f123639d7ef4cd
//! 8       32    write_authority (pubkey, unused here)
//! 40      1     verification_level discriminant (0 = Partial, 1 = Full)
//! 41      0/1   num_signatures, Partial only
//! 41/42   32    feed_id
//! +32     8     price (i64)
//! +40     8     conf (u64)
//! +48     4     exponent (i32)
//! +52     8     publish_time (i64, unix seconds)
//! +60     8     prev_publish_time (unused)
//! +68     8     ema_price (unused)
//! +76     8     ema_conf (unused)
//! +84     8     posted_slot
//!
//! A Full update is 134 bytes, a Partial update 135 bytes.

use crate::errors::PredictionMarketError;
use crate::state::{sol_usd_feed_id, MAX_CONF_BPS, MAX_ORACLE_AGE_SECS};
use solana_program::pubkey::Pubkey;

pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
pub const PRICE_UPDATE_V2_LEN_FULL: usize = 134;

/// A validated Pyth SOL/USD reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OraclePrice {
    /// Price in micro USD (1 USD = 1_000_000). $70.00 = 70_000_000.
    pub price_micro_usd: i64,
    /// Unix seconds the price was published.
    pub publish_time: i64,
    /// Confidence interval in basis points of the price (100 = 1%).
    pub conf_bps: u64,
}

/// Parse a PriceUpdateV2 account's raw bytes. Does not check the owner;
/// callers must pass the account owner separately (see `validate_price_update`).
pub fn parse_price_update(data: &[u8]) -> Result<OraclePrice, PredictionMarketError> {
    if data.len() < PRICE_UPDATE_V2_LEN_FULL {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    if data[0..8] != PRICE_UPDATE_V2_DISCRIMINATOR {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    // Verification level: 1 = Full. Partial (0) is rejected, it is not
    // safe to settle on.
    if data[40] != 1 {
        return Err(PredictionMarketError::OracleNotFullyVerified);
    }
    let off = 41usize;
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(&data[off..off + 32]);
    if feed_id != sol_usd_feed_id() {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    let price = i64::from_le_bytes(data[off + 32..off + 40].try_into().unwrap());
    let conf = u64::from_le_bytes(data[off + 40..off + 48].try_into().unwrap());
    let exponent = i32::from_le_bytes(data[off + 48..off + 52].try_into().unwrap());
    let publish_time = i64::from_le_bytes(data[off + 52..off + 60].try_into().unwrap());

    if price <= 0 {
        return Err(PredictionMarketError::OraclePriceNonPositive);
    }
    if !( -18..=0).contains(&exponent) {
        return Err(PredictionMarketError::OracleExponentOutOfRange);
    }
    // Confidence must be at most 1% of the price. conf and price share
    // the same exponent, so the ratio is exponent independent.
    let conf_bps = (conf as u128)
        .checked_mul(10_000)
        .and_then(|v| v.checked_div(price as u128))
        .ok_or(PredictionMarketError::ArithmeticOverflow)? as u64;
    if conf_bps > MAX_CONF_BPS {
        return Err(PredictionMarketError::OracleConfidenceTooHigh);
    }
    let price_micro_usd = to_micro_usd(price, exponent)?;
    Ok(OraclePrice {
        price_micro_usd,
        publish_time,
        conf_bps,
    })
}

/// Convert a Pyth price (integer + exponent) to micro USD.
/// price_micro = price * 10^(6 + exponent). Exponent is in [-18, 0].
pub fn to_micro_usd(price: i64, exponent: i32) -> Result<i64, PredictionMarketError> {
    let shift = 6i32 + exponent;
    let v = price as i128;
    let out = if shift >= 0 {
        let factor = 10i128
            .checked_pow(shift as u32)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        v.checked_mul(factor)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?
    } else {
        let divisor = 10i128
            .checked_pow((-shift) as u32)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        v.checked_div(divisor)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?
    };
    i64::try_from(out).map_err(|_| PredictionMarketError::ArithmeticOverflow)
}

/// Full validation of a price update account: owner, contents, and
/// freshness against the clock. `owner` is the account's program owner.
pub fn validate_price_update(
    owner: &Pubkey,
    data: &[u8],
    clock_unix: i64,
) -> Result<OraclePrice, PredictionMarketError> {
    if *owner != crate::state::pyth_receiver_program_id() {
        return Err(PredictionMarketError::OracleOwnerMismatch);
    }
    let price = parse_price_update(data)?;
    if price.publish_time > clock_unix + 60 {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    if clock_unix - price.publish_time > MAX_ORACLE_AGE_SECS {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    Ok(price)
}

/// Parimutuel payout: a winner's share of the pot, in proportion to stake.
/// `amount` is the winner's stake on the winning side, `total_winning` the
/// total staked on the winning side, `pot` the whole pot. Integer division:
/// a few base units of dust can remain in the vault, by design.
pub fn parimutuel_share(
    amount: u64,
    total_winning: u64,
    pot: u64,
) -> Result<u64, PredictionMarketError> {
    if total_winning == 0 {
        return Err(PredictionMarketError::ArithmeticOverflow);
    }
    let share = (amount as u128)
        .checked_mul(pot as u128)
        .and_then(|v| v.checked_div(total_winning as u128))
        .ok_or(PredictionMarketError::ArithmeticOverflow)?;
    u64::try_from(share).map_err(|_| PredictionMarketError::ArithmeticOverflow)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a synthetic Full PriceUpdateV2 account for SOL/USD.
    fn make_update(price: i64, conf: u64, exponent: i32, publish_time: i64) -> Vec<u8> {
        let mut data = vec![0u8; PRICE_UPDATE_V2_LEN_FULL];
        data[0..8].copy_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
        data[40] = 1; // Full
        let off = 41;
        data[off..off + 32].copy_from_slice(&sol_usd_feed_id());
        data[off + 32..off + 40].copy_from_slice(&price.to_le_bytes());
        data[off + 40..off + 48].copy_from_slice(&conf.to_le_bytes());
        data[off + 48..off + 52].copy_from_slice(&exponent.to_le_bytes());
        data[off + 52..off + 60].copy_from_slice(&publish_time.to_le_bytes());
        data
    }

    #[test]
    fn parses_live_layout_and_converts_to_micro_usd() {
        // Live devnet values, 4 Dec 2026 08:07:54 UTC: price 6675567025,
        // exponent -8, conf 3162249. That is $66.75567025.
        let data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        let p = parse_price_update(&data).unwrap();
        assert_eq!(p.price_micro_usd, 66_755_670);
        assert_eq!(p.publish_time, 1_796_371_674);
        assert!(p.conf_bps < 100, "live conf is 0.047%, under the 1% limit");
    }

    #[test]
    fn rejects_wrong_feed() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[41] ^= 0xff;
        assert_eq!(
            parse_price_update(&data),
            Err(PredictionMarketError::OracleFeedMismatch)
        );
    }

    #[test]
    fn rejects_partial_verification() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[40] = 0;
        assert_eq!(
            parse_price_update(&data),
            Err(PredictionMarketError::OracleNotFullyVerified)
        );
    }

    #[test]
    fn rejects_confidence_over_one_percent() {
        // conf 2% of price.
        let data = make_update(6_675_567_025, 133_511_340, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data),
            Err(PredictionMarketError::OracleConfidenceTooHigh)
        );
    }

    #[test]
    fn rejects_non_positive_price_and_bad_exponent() {
        let data = make_update(0, 1, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data),
            Err(PredictionMarketError::OraclePriceNonPositive)
        );
        let data = make_update(100, 1, 2, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data),
            Err(PredictionMarketError::OracleExponentOutOfRange)
        );
    }

    #[test]
    fn parimutuel_splits_the_pot() {
        // Pot 100 USDC, winning side total 60, winner staked 30 -> 50.
        assert_eq!(parimutuel_share(30_000_000, 60_000_000, 100_000_000).unwrap(), 50_000_000);
        // Losing side gets nothing; handled by caller, share math still works.
        assert_eq!(parimutuel_share(0, 60_000_000, 100_000_000).unwrap(), 0);
        assert_eq!(
            parimutuel_share(10, 0, 100),
            Err(PredictionMarketError::ArithmeticOverflow)
        );
    }

    #[test]
    fn micro_usd_conversion_edges() {
        assert_eq!(to_micro_usd(70_000_000, -6).unwrap(), 70_000_000);
        assert_eq!(to_micro_usd(7_000_000_000, -8).unwrap(), 70_000_000);
        assert_eq!(to_micro_usd(70, 0).unwrap(), 70_000_000);
    }
}
