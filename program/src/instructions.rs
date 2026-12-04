//! Instruction handlers (native Solana program, no Anchor).
//!
//! Five instructions: CreateMarket, PlaceBet, Resolve, CancelStale, Claim.
//! Account order for each instruction is documented in SPEC.md and in the
//! frontend (`frontend/src/lib/solana.ts` builds the same order).

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
    system_instruction,
};

use crate::errors::PredictionMarketError;
use crate::oracle::{parimutuel_share, validate_price_update};
use crate::state::{
    Market, Position, MARKET_LEN, MARKET_SEED, MAX_QUESTION_LEN, POSITION_LEN, POSITION_SEED,
    SETTLEMENT_WINDOW_SECS, SIDE_NO, SIDE_YES, STATUS_CANCELLED, STATUS_OPEN, STATUS_RESOLVED,
    VAULT_SEED,
};

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum PredictionMarketInstruction {
    /// Create a market. Args: market id (u64), question, threshold in micro USD, close unix time.
    CreateMarket {
        id: u64,
        question: String,
        threshold_micro_usd: u64,
        close_ts: i64,
    },
    /// Bet on a side. Args: side (1 Yes, 2 No), amount in USDC base units (6 decimals).
    PlaceBet { side: u8, amount: u64 },
    /// Resolve with the Pyth SOL/USD price. No args.
    Resolve,
    /// Cancel after the 7-day grace period. No args.
    CancelStale,
    /// Claim winnings (resolved) or a refund (cancelled). No args.
    Claim,
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let instruction = PredictionMarketInstruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match instruction {
        PredictionMarketInstruction::CreateMarket {
            id,
            question,
            threshold_micro_usd,
            close_ts,
        } => create_market(program_id, accounts, id, &question, threshold_micro_usd, close_ts),
        PredictionMarketInstruction::PlaceBet { side, amount } => {
            place_bet(program_id, accounts, side, amount)
        }
        PredictionMarketInstruction::Resolve => resolve(program_id, accounts),
        PredictionMarketInstruction::CancelStale => cancel_stale(program_id, accounts),
        PredictionMarketInstruction::Claim => claim(program_id, accounts),
    }
}

fn load_market(account: &AccountInfo) -> Result<Market, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < MARKET_LEN {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    let market = Market::try_from_slice(&data[..MARKET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if market.discriminator != Market::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(market)
}

fn save_market(account: &AccountInfo, market: &Market) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    market
        .serialize(&mut &mut data[..MARKET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn load_position(account: &AccountInfo) -> Result<Position, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < POSITION_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let position = Position::try_from_slice(&data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if position.discriminator != Position::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(position)
}

fn save_position(account: &AccountInfo, position: &Position) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    position
        .serialize(&mut &mut data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    new_account: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
    program_id: &Pubkey,
    seeds: &[&[u8]],
    space: usize,
) -> ProgramResult {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            new_account.key,
            lamports,
            space as u64,
            program_id,
        ),
        &[payer.clone(), new_account.clone(), system_program.clone()],
        &[seeds],
    )
}

/// Build the signer seeds for a market PDA. `id_bytes` must be the
/// little-endian bytes of the market id, kept alive by the caller.
fn market_signer_seeds<'a>(
    creator: &'a Pubkey,
    id_bytes: &'a [u8],
    bump: &'a [u8],
) -> [&'a [u8]; 4] {
    [MARKET_SEED, creator.as_ref(), id_bytes, bump]
}

fn check_token_mint(account: &AccountInfo, expected_mint: &Pubkey) -> ProgramResult {
    let data = account.try_borrow_data()?;
    if data.len() < 32 {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    let mint = Pubkey::new_from_array(data[0..32].try_into().unwrap());
    if &mint != expected_mint {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    Ok(())
}

fn create_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    id: u64,
    question: &str,
    threshold_micro_usd: u64,
    close_ts: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let creator = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let rent_account = next_account_info(iter)?;

    if !creator.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if question.is_empty() || question.len() > MAX_QUESTION_LEN {
        return Err(PredictionMarketError::QuestionTooLong.into());
    }
    if threshold_micro_usd == 0 {
        return Err(PredictionMarketError::InvalidThreshold.into());
    }
    let clock = Clock::get()?;
    if close_ts <= clock.unix_timestamp {
        return Err(PredictionMarketError::InvalidCloseTime.into());
    }
    if *mint_account.key != crate::state::usdc_mint_devnet() {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    if market_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let (market_pda, market_bump) = Pubkey::find_program_address(
        &[MARKET_SEED, creator.key.as_ref(), &id.to_le_bytes()],
        program_id,
    );
    if market_pda != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (vault_pda, vault_bump) =
        Pubkey::find_program_address(&[VAULT_SEED, market_pda.as_ref()], program_id);
    if vault_pda != *vault_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let id_bytes = id.to_le_bytes();
    let bump = [market_bump];
    create_pda_account(
        creator,
        market_account,
        system_program,
        program_id,
        &market_signer_seeds(creator.key, &id_bytes, &bump),
        MARKET_LEN,
    )?;

    // Vault token account, owned by the market PDA.
    let rent = Rent::get()?;
    let vault_lamports = rent.minimum_balance(spl_token::state::Account::LEN);
    let vault_seeds: [&[u8]; 3] = [VAULT_SEED, market_pda.as_ref(), &[vault_bump]];
    invoke_signed(
        &system_instruction::create_account(
            creator.key,
            vault_account.key,
            vault_lamports,
            spl_token::state::Account::LEN as u64,
            &spl_token::id(),
        ),
        &[
            creator.clone(),
            vault_account.clone(),
            system_program.clone(),
        ],
        &[&vault_seeds[..]],
    )?;
    invoke(
        &spl_token::instruction::initialize_account(
            &spl_token::id(),
            vault_account.key,
            mint_account.key,
            &market_pda,
        )?,
        &[
            vault_account.clone(),
            mint_account.clone(),
            market_account.clone(),
            rent_account.clone(),
        ],
    )?;

    let mut market = Market::new(
        *creator.key,
        question,
        threshold_micro_usd,
        close_ts,
        market_bump,
        vault_bump,
    );
    market.set_id(id);
    save_market(market_account, &market)?;
    msg!(
        "Market created: {} closes at {}, threshold {} micro USD",
        question,
        close_ts,
        threshold_micro_usd
    );
    Ok(())
}

fn place_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    side: u8,
    amount: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if side != SIDE_YES && side != SIDE_NO {
        return Err(PredictionMarketError::InvalidSide.into());
    }
    if amount == 0 {
        return Err(PredictionMarketError::InvalidAmount.into());
    }
    let mut market = load_market(market_account)?;
    let clock = Clock::get()?;
    if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(vault_account, &crate::state::usdc_mint_devnet())?;

    let (position_pda, position_bump) = Pubkey::find_program_address(
        &[
            POSITION_SEED,
            market_account.key.as_ref(),
            bettor.key.as_ref(),
        ],
        program_id,
    );
    if position_pda != *position_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let mut position = if position_account.lamports() == 0 {
        let bump = [position_bump];
        let seeds: [&[u8]; 4] = [
            POSITION_SEED,
            market_account.key.as_ref(),
            bettor.key.as_ref(),
            &bump,
        ];
        create_pda_account(
            bettor,
            position_account,
            system_program,
            program_id,
            &seeds,
            POSITION_LEN,
        )?;
        Position::new(*market_account.key, *bettor.key, side)
    } else {
        let p = load_position(position_account)?;
        if p.side != side {
            return Err(PredictionMarketError::InvalidSide.into());
        }
        if p.bettor != *bettor.key || p.market != *market_account.key {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        p
    };

    // transfer_checked needs a mint account, which PlaceBet does not pass
    // in, and the old code passed the token program as the authority.
    // Use plain transfer instead. The mint is already checked above
    // with check_token_mint on both token accounts, so this is safe.
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            bettor_token_account.key,
            vault_account.key,
            bettor.key,
            &[],
            amount,
        )?,
        &[
            bettor_token_account.clone(),
            vault_account.clone(),
            bettor.clone(),
        ],
    )?;

    if side == SIDE_YES {
        market.total_yes = market
            .total_yes
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        position.amount_yes = position
            .amount_yes
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
    } else {
        market.total_no = market
            .total_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        position.amount_no = position
            .amount_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    Ok(())
}

fn resolve(_program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let resolver = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let price_update = next_account_info(iter)?;

    if !resolver.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    match market.status {
        STATUS_RESOLVED => return Err(PredictionMarketError::AlreadyResolved.into()),
        STATUS_CANCELLED => return Err(PredictionMarketError::MarketNotOpen.into()),
        _ => {}
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.close_ts {
        return Err(PredictionMarketError::TooEarlyToResolve.into());
    }
    let price_data = price_update.try_borrow_data()?;
    let price = validate_price_update(price_update.owner, &price_data, clock.unix_timestamp)?;
    // The price used must have been published inside the 10-minute
    // settlement window after close. A later price cannot settle this
    // market; if nobody resolves inside the window, the market stays
    // open until the grace period ends, then it can be cancelled.
    if price.publish_time < market.close_ts {
        return Err(PredictionMarketError::OraclePriceTooOld.into());
    }
    if price.publish_time > market.close_ts + SETTLEMENT_WINDOW_SECS {
        return Err(PredictionMarketError::SettlementWindowPassed.into());
    }

    market.winning_side = if price.price_micro_usd > market.threshold_micro_usd as i64 {
        SIDE_YES
    } else {
        SIDE_NO
    };
    market.resolved_price_micro = price.price_micro_usd;
    market.resolved_at = clock.unix_timestamp;
    market.status = STATUS_RESOLVED;
    save_market(market_account, &market)?;
    msg!(
        "Market resolved: price {} micro USD, threshold {}, winner {}",
        price.price_micro_usd,
        market.threshold_micro_usd,
        market.winning_side
    );
    Ok(())
}

fn cancel_stale(_program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let caller = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;

    if !caller.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    match market.status {
        STATUS_RESOLVED => return Err(PredictionMarketError::AlreadyResolved.into()),
        STATUS_CANCELLED => return Err(PredictionMarketError::MarketNotOpen.into()),
        _ => {}
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.grace_deadline {
        return Err(PredictionMarketError::TooEarlyToResolve.into());
    }
    market.status = STATUS_CANCELLED;
    save_market(market_account, &market)?;
    msg!("Market cancelled after grace period; bettors can claim refunds");
    Ok(())
}

fn claim(_program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if position.is_claimed() {
        return Err(PredictionMarketError::AlreadyClaimed.into());
    }
    let payout = match market.status {
        STATUS_RESOLVED => {
            if position.side == market.winning_side {
                parimutuel_share(
                    position.stake(),
                    market.total_winning(),
                    market.total_pot(),
                )?
            } else {
                0
            }
        }
        STATUS_CANCELLED => position.stake(),
        _ => return Err(PredictionMarketError::NotResolved.into()),
    };
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(vault_account, &crate::state::usdc_mint_devnet())?;

    position.claimed = 1;
    if payout > 0 {
        let id = market.market_id();
        let id_bytes = id.to_le_bytes();
        let bump = [market.market_bump];
        let seeds = market_signer_seeds(&market.creator, &id_bytes, &bump);
        // Same fix as PlaceBet: transfer_checked needs a mint account,
        // which Claim does not pass in, and the old code passed the
        // token program as the authority. Use plain transfer instead.
        // Both token accounts are mint checked above.
        invoke_signed(
            &spl_token::instruction::transfer(
                &spl_token::id(),
                vault_account.key,
                bettor_token_account.key,
                market_account.key,
                &[],
                payout,
            )?,
            &[
                vault_account.clone(),
                bettor_token_account.clone(),
                market_account.clone(),
            ],
            &[&seeds[..]],
        )?;
        market.total_claimed = market
            .total_claimed
            .checked_add(payout)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    msg!("Claim paid {} base units to {}", payout, bettor.key);
    Ok(())
}

#[cfg(test)]
mod encoding_tests {
    use super::*;
    #[test]
    fn create_market_borsh_discriminant_is_one_byte() {
        let ix = PredictionMarketInstruction::CreateMarket {
            id: 1997988,
            question: "Will SOL close above $68 in 30m?".to_string(),
            threshold_micro_usd: 68000000,
            close_ts: 1796380200,
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b.len(), 61);
        assert_eq!(b[0], 0);
        assert_eq!(&b[1..9], &1997988u64.to_le_bytes());
        assert_eq!(&b[9..13], &32u32.to_le_bytes());
    }
}
