//! Account layouts, seeds and verified constants.
//!
//! Layouts are sized to the spec: Market is 343 bytes, Position is 90 bytes
//! (Borsh serialised size, no padding, fixed-size fields only).
//!
//! Verified live on Solana devnet 4 Dec 2026 (see SPEC.md):
//! - devnet USDC mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU, 6 decimals,
//!   owned by the SPL Token program.
//! - Pyth Core receiver rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
//!   (same address on mainnet and devnet, docs.pyth.network contract-addresses).
//! - SOL/USD feed id ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d,
//!   sponsored push-feed account 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE,
//!   read live on devnet: owner = receiver, Full verification, price
//!   $66.75567025, confidence $0.0316 (0.047%), publish time 2026-12-04 08:07:54 UTC.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::pubkey::Pubkey;
use std::str::FromStr;

pub const MARKET_SEED: &[u8] = b"market";
pub const VAULT_SEED: &[u8] = b"vault";
pub const POSITION_SEED: &[u8] = b"position";

/// Borsh size of a Market account. See the field table in SPEC.md.
pub const MARKET_LEN: usize = 343;
/// Borsh size of a Position account, house mode (94 bytes, locked odds).
/// Old parimutuel positions are 90 bytes and have no locked odds.
pub const POSITION_LEN: usize = 94;
/// Borsh size of a parimutuel Position account, before house mode.
pub const POSITION_LEN_V1: usize = 90;

/// Question text is stored fixed-size, UTF-8, zero padded.
pub const MAX_QUESTION_LEN: usize = 160;

/// Devnet USDC mint (Circle), 6 decimals. Verified live on devnet.
pub const USDC_MINT_DEVNET: &str = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
/// Mainnet USDC mint, listed only so nobody wires the wrong one in by accident.
/// This program refuses any mint that is not the devnet mint.
pub const USDC_MINT_MAINNET: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

pub fn usdc_mint_devnet() -> Pubkey {
    Pubkey::from_str(USDC_MINT_DEVNET).expect("devnet USDC mint is a valid pubkey")
}

/// Pyth Core receiver program (Pyth Core, post 26 Aug 2026 upgrade).
/// Same address on Solana mainnet and devnet.
pub const PYTH_RECEIVER_PROGRAM_ID: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

pub fn pyth_receiver_program_id() -> Pubkey {
    Pubkey::from_str(PYTH_RECEIVER_PROGRAM_ID).expect("pyth receiver id is a valid pubkey")
}

/// Pyth SOL/USD price feed id (32 bytes, hex).
pub const SOL_USD_FEED_ID_HEX: &str =
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

pub fn sol_usd_feed_id() -> [u8; 32] {
    let mut out = [0u8; 32];
    for (i, chunk) in SOL_USD_FEED_ID_HEX.as_bytes().chunks(2).enumerate() {
        let s = std::str::from_utf8(chunk).expect("feed id is ascii hex");
        out[i] = u8::from_str_radix(s, 16).expect("feed id is hex");
    }
    out
}

/// Sponsored Pyth push-feed account for SOL/USD on Solana devnet.
/// Owned by the Pyth receiver, continuously updated by Pyth's crank.
/// The program does NOT hard-require this address: resolve takes any
/// PriceUpdateV2 account and checks owner, feed id, verification and
/// confidence itself. This constant is the convenient default for clients.
pub const SOL_USD_PUSH_FEED_ACCOUNT_DEVNET: &str =
    "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";

/// Settlement window after close during which resolve must use a price
/// published in that window: 10 minutes.
pub const SETTLEMENT_WINDOW_SECS: i64 = 600;
/// Grace period after close: 7 days. After it, anyone may cancel the market.
pub const GRACE_PERIOD_SECS: i64 = 7 * 24 * 60 * 60;
/// Oracle confidence limit: 1% of price (100 basis points).
pub const MAX_CONF_BPS: u64 = 100;
/// Oracle price must not be older than this many seconds versus the clock
/// when resolve is called (the settlement-window check is stricter).
pub const MAX_ORACLE_AGE_SECS: i64 = 600;
/// Default market threshold for the first market: $70.00, in micro USD.
pub const DEFAULT_THRESHOLD_MICRO_USD: u64 = 70_000_000;

/// Market status.
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_RESOLVED: u8 = 1;
pub const STATUS_CANCELLED: u8 = 2;

/// Market mode, stored in reserved[8]. 0 parimutuel, 1 house odds.
pub const MODE_PARIMUTUEL: u8 = 0;
pub const MODE_HOUSE: u8 = 1;

/// House odds limits, revised 4 Dec 2026, 23:13 WAT, at Superfly's
/// say so: the ONLY safety is a 100 USDC payout cap per bet and
/// per slip, no matter the stake and the odds, like Sporty. There
/// is no per market net liability cap and no per market total
/// stakes cap any more: a 5 USDC bet at 50.00x pays 250 USDC gross,
/// so it pays 100 USDC capped, not 250. The pool must still cover
/// the capped payout, that is the only other check.
pub const HOUSE_MAX_BET_BASE: u64 = 5_000_000; // 5 USDC
pub const HOUSE_MAX_BET_LAST_MIN_BASE: u64 = 1_000_000; // 1 USDC, last 60s
pub const HOUSE_LAST_MIN_SECS: i64 = 60;
pub const HOUSE_MAX_PAYOUT_BASE: u64 = 100_000_000; // 100 USDC, the only safety
pub const HOUSE_MIN_ODDS_MILLI: u32 = 1010; // 1.01x
pub const HOUSE_MAX_ODDS_MILLI: u32 = 50_000; // 50.00x
pub const HOUSE_OVERROUND_BPS: u64 = 10500; // 1.05x, 5 percent margin
pub const HOUSE_SIGMA_HOURLY_BPS: u64 = 300; // 3.0 percent per hour, x10000, cash out v2 5 Dec 2026, was 150
pub const HOUSE_FLOW_WEIGHT_BPS: u64 = 500; // 0.05, x10000, cash out v2 5 Dec 2026, was 1500
pub const HOUSE_CASHOUT_FEE_BPS: u64 = 500; // 5 percent house cut on cash out

/// HousePool PDA seed.
pub const HOUSE_SEED: &[u8] = b"house";

/// Multi bet (accumulator) limits, decided 4 Dec 2026.
/// One slip, one stake, combined odds multiply, max payout
/// 100 USDC per slip. The 100 USDC cap is per slip, it is not
/// the pool target: the house pool has no target, keep claiming
/// devnet USDC from the Circle faucet and sending it to the
/// pool until Superfly says stop.
pub const MULTI_SEED: &[u8] = b"multi";
pub const MULTI_MAX_LEGS: usize = 6;
pub const MULTI_MIN_LEGS: usize = 2;
pub const MULTI_MIN_STAKE_BASE: u64 = 1_000_000; // 1 USDC
pub const MULTI_MAX_STAKE_BASE: u64 = 50_000_000; // 50 USDC per slip
pub const MULTI_MAX_PAYOUT_BASE: u64 = 100_000_000; // 100 USDC max payout
pub const MULTI_MAX_COMBINED_ODDS_MILLI: u32 = 1_000_000; // 1000x, display cap
/// Borsh size of a MultiBet account: 62 byte header + 6 legs of 38 bytes.
pub const MULTI_BET_LEN: usize = 290;

/// Multi bet status.
pub const MULTI_STATUS_OPEN: u8 = 0;
pub const MULTI_STATUS_LOST: u8 = 1;
pub const MULTI_STATUS_CLAIMED: u8 = 2;
pub const MULTI_STATUS_CASHED_OUT: u8 = 3;
pub const MULTI_STATUS_REFUNDED: u8 = 4;

/// Leg result, written onto the slip when the leg market settles.
pub const MULTI_LEG_PENDING: u8 = 0;
pub const MULTI_LEG_WON: u8 = 1;
pub const MULTI_LEG_LOST: u8 = 2;
pub const MULTI_LEG_VOID: u8 = 3;

/// Bet side.
pub const SIDE_YES: u8 = 1;
pub const SIDE_NO: u8 = 2;

/// Market account, 343 bytes Borsh.
///
/// Field sizes: discriminator 8, creator 32, question 160, threshold 8,
/// feed_id 32, close_ts 8, settle_deadline 8, grace_deadline 8,
/// total_yes 8, total_no 8, total_claimed 8, status 1, winning_side 1,
/// resolved_price_micro 8, resolved_at 8, market_bump 1, vault_bump 1,
/// reserved 35. Total: 343.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Market {
    pub discriminator: [u8; 8],
    pub creator: Pubkey,
    pub question: [u8; MAX_QUESTION_LEN],
    pub threshold_micro_usd: u64,
    pub feed_id: [u8; 32],
    pub close_ts: i64,
    pub settle_deadline: i64,
    pub grace_deadline: i64,
    pub total_yes: u64,
    pub total_no: u64,
    pub total_claimed: u64,
    pub status: u8,
    pub winning_side: u8,
    pub resolved_price_micro: i64,
    pub resolved_at: i64,
    pub market_bump: u8,
    pub vault_bump: u8,
    pub reserved: [u8; 35],
}

impl Market {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDMKT\0";

    pub fn new(
        creator: Pubkey,
        question: &str,
        threshold_micro_usd: u64,
        close_ts: i64,
        market_bump: u8,
        vault_bump: u8,
    ) -> Self {
        let mut q = [0u8; MAX_QUESTION_LEN];
        q[..question.len()].copy_from_slice(question.as_bytes());
        Self {
            discriminator: Self::DISCRIMINATOR,
            creator,
            question: q,
            threshold_micro_usd,
            feed_id: sol_usd_feed_id(),
            close_ts,
            settle_deadline: close_ts + SETTLEMENT_WINDOW_SECS,
            grace_deadline: close_ts + GRACE_PERIOD_SECS,
            total_yes: 0,
            total_no: 0,
            total_claimed: 0,
            status: STATUS_OPEN,
            winning_side: 0,
            resolved_price_micro: 0,
            resolved_at: 0,
            market_bump,
            vault_bump,
            reserved: [0u8; 35],
        }
    }

    /// The market id is stored in the first 8 bytes of `reserved` so the
    /// program can re-derive the market PDA seeds when it signs for the
    /// vault on claim. The id is part of the PDA seeds
    /// ["market", creator, id_le].
    pub fn set_id(&mut self, id: u64) {
        self.reserved[0..8].copy_from_slice(&id.to_le_bytes());
    }

    pub fn market_id(&self) -> u64 {
        u64::from_le_bytes(self.reserved[0..8].try_into().unwrap())
    }

    pub fn question_str(&self) -> &str {
        let end = self
            .question
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(MAX_QUESTION_LEN);
        std::str::from_utf8(&self.question[..end]).unwrap_or("")
    }

    pub fn total_pot(&self) -> u64 {
        self.total_yes.saturating_add(self.total_no)
    }

    pub fn total_winning(&self) -> u64 {
        match self.winning_side {
            SIDE_YES => self.total_yes,
            SIDE_NO => self.total_no,
            _ => 0,
        }
    }

    /// Market mode, reserved[8]: 0 parimutuel, 1 house odds.
    pub fn mode(&self) -> u8 {
        self.reserved[8]
    }

    pub fn set_mode(&mut self, mode: u8) {
        self.reserved[8] = mode;
    }

    /// Gross payout owed if Yes wins, reserved[9..17], house mode only.
    /// This is the capped payout owed, at most 100 USDC per bet, so
    /// the sum on a side is what the pool must cover if that side wins.
    pub fn yes_liability(&self) -> u64 {
        u64::from_le_bytes(self.reserved[9..17].try_into().unwrap())
    }

    pub fn set_yes_liability(&mut self, v: u64) {
        self.reserved[9..17].copy_from_slice(&v.to_le_bytes());
    }

    /// Gross payout owed if No wins, reserved[17..25], house mode only.
    pub fn no_liability(&self) -> u64 {
        u64::from_le_bytes(self.reserved[17..25].try_into().unwrap())
    }

    pub fn set_no_liability(&mut self, v: u64) {
        self.reserved[17..25].copy_from_slice(&v.to_le_bytes());
    }

    /// Net loss helper, kept for bookkeeping only. There is no cap
    /// on it any more: the only safety is the 100 USDC payout cap.
    pub fn net_loss_if_wins(&self, side: u8, amount: u64, odds_milli: u32) -> u64 {
        let liability = match side {
            SIDE_YES => self.yes_liability(),
            SIDE_NO => self.no_liability(),
            _ => 0,
        };
        let new_liability = liability.saturating_add(
            (amount as u128)
                .saturating_mul(odds_milli as u128)
                .saturating_div(1000) as u64,
        );
        let pot = self
            .total_pot()
            .saturating_add(amount);
        new_liability.saturating_sub(pot)
    }
}

/// Position account, 94 bytes Borsh, house mode.
///
/// Field sizes: discriminator 8, market 32, bettor 32, side 1, claimed 1,
/// amount_yes 8, amount_no 8, locked_odds_milli 4. Total: 94. Only one of
/// amount_yes / amount_no is non-zero: one position per bettor per market,
/// one side. locked_odds_milli is the fixed odds locked at bet time,
/// odds x 1000, for example 2810 for 2.81x. House mode only; old
/// parimutuel positions are 90 bytes with no locked odds field.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Position {
    pub discriminator: [u8; 8],
    pub market: Pubkey,
    pub bettor: Pubkey,
    pub side: u8,
    pub claimed: u8,
    pub amount_yes: u64,
    pub amount_no: u64,
    pub locked_odds_milli: u32,
}

impl Position {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDPOS\0";

    pub fn new(market: Pubkey, bettor: Pubkey, side: u8) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            market,
            bettor,
            side,
            claimed: 0,
            amount_yes: 0,
            amount_no: 0,
            locked_odds_milli: 0,
        }
    }

    pub fn stake(&self) -> u64 {
        self.amount_yes.saturating_add(self.amount_no)
    }

    /// Gross payout if this position wins, house mode: stake x locked odds.
    pub fn house_payout(&self) -> u64 {
        (self.stake() as u128)
            .saturating_mul(self.locked_odds_milli as u128)
            .saturating_div(1000) as u64
    }

    pub fn is_claimed(&self) -> bool {
        self.claimed != 0
    }
}

/// One leg of a multi bet: one market, one side, odds locked at
/// placement. 38 bytes Borsh: market 32, side 1, locked odds 4,
/// result 1.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiLeg {
    pub market: Pubkey,
    pub side: u8,
    pub locked_odds_milli: u32,
    pub result: u8,
}

impl MultiLeg {
    pub fn new(market: Pubkey, side: u8, locked_odds_milli: u32) -> Self {
        Self {
            market,
            side,
            locked_odds_milli,
            result: MULTI_LEG_PENDING,
        }
    }
}

/// Multi bet (accumulator) account, 290 bytes Borsh.
///
/// One record per slip, not one position per market. It holds the
/// owner, the single stake, the locked odds for each leg, the
/// combined odds, the capped payout agreed at placement, and the
/// list of legs. Each leg points to its market, but the bet itself
/// is one record with one status: Open, Lost, Claimed, CashedOut
/// or Refunded. Placement is all or nothing, claim is one payment
/// for the whole slip, and leg results are written onto the slip
/// as markets settle.
///
/// Field sizes: discriminator 8, owner 32, stake 8,
/// combined_odds_milli 4, capped_payout 8, leg_count 1, status 1,
/// legs 6 x 38. Total: 290.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiBet {
    pub discriminator: [u8; 8],
    pub owner: Pubkey,
    pub stake: u64,
    pub combined_odds_milli: u32,
    pub capped_payout: u64,
    pub leg_count: u8,
    pub status: u8,
    pub legs: [MultiLeg; MULTI_MAX_LEGS],
}

impl MultiBet {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDMULT";

    pub fn new(
        owner: Pubkey,
        stake: u64,
        combined_odds_milli: u32,
        capped_payout: u64,
        legs: [MultiLeg; MULTI_MAX_LEGS],
        leg_count: u8,
    ) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            owner,
            stake,
            combined_odds_milli,
            capped_payout,
            leg_count,
            status: MULTI_STATUS_OPEN,
            legs,
        }
    }

    pub fn is_settled(&self) -> bool {
        self.status != MULTI_STATUS_OPEN
    }

    pub fn legs(&self) -> &[MultiLeg] {
        &self.legs[..self.leg_count as usize]
    }

    /// Gross payout if the slip wins in full, house mode:
    /// the capped payout agreed at placement.
    pub fn payout(&self) -> u64 {
        self.capped_payout
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn market_borsh_size_is_343() {
        let m = Market::new(
            Pubkey::new_unique(),
            "Will SOL close above $70 by Friday?",
            DEFAULT_THRESHOLD_MICRO_USD,
            1_796_371_200,
            255,
            254,
        );
        let bytes = borsh::to_vec(&m).unwrap();
        assert_eq!(bytes.len(), MARKET_LEN, "Market must be 343 bytes");
        assert_eq!(m.total_pot(), 0);
        assert_eq!(m.question_str(), "Will SOL close above $70 by Friday?");
        assert_eq!(m.settle_deadline, m.close_ts + SETTLEMENT_WINDOW_SECS);
        assert_eq!(m.grace_deadline, m.close_ts + GRACE_PERIOD_SECS);
    }

    #[test]
    fn position_borsh_size_is_94() {
        let p = Position::new(Pubkey::new_unique(), Pubkey::new_unique(), SIDE_YES);
        let bytes = borsh::to_vec(&p).unwrap();
        assert_eq!(bytes.len(), POSITION_LEN, "Position must be 94 bytes");
        assert_eq!(p.stake(), 0);
        assert!(!p.is_claimed());
        assert_eq!(p.locked_odds_milli, 0);
    }

    #[test]
    fn multi_bet_borsh_size_is_290() {
        let legs = [
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1810),
            MultiLeg::new(Pubkey::new_unique(), SIDE_NO, 1700),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1900),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
        ];
        let m = MultiBet::new(
            Pubkey::new_unique(),
            10_000_000,
            5814,
            58_140_000,
            legs,
            3,
        );
        let bytes = borsh::to_vec(&m).unwrap();
        assert_eq!(bytes.len(), MULTI_BET_LEN, "MultiBet must be 290 bytes");
        assert_eq!(m.legs().len(), 3);
        assert!(!m.is_settled());
        assert_eq!(m.payout(), 58_140_000);
    }

    #[test]
    fn feed_id_parses() {
        assert_eq!(sol_usd_feed_id()[0], 0xef);
        assert_eq!(sol_usd_feed_id()[31], 0x6d);
    }
}
