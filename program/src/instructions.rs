//! Instruction handlers (native Solana program, no Anchor).
//!
//! Seven instructions: CreateMarket, PlaceBet, Resolve, CancelStale,
//! Claim, CashOut, FundPool. Account order for each instruction is
//! documented in SPEC.md and in the frontend
//! (`frontend/src/lib/solana.ts` builds the same order).
//!
//! House mode (mode 1): fixed odds locked at bet time, payout from
//! the HousePool, losing stakes stay in the pool and fund future
//! payouts. Parimutuel mode (mode 0) is unchanged, winners split the
//! pot from the market vault.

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
use crate::oracle::{
    cashout_payout, claim_payout, house_claim_payout, house_odds_milli, validate_price_update,
};
use crate::state::{
    Market, Position, HOUSE_LAST_MIN_SECS, HOUSE_MAX_BET_BASE,
    HOUSE_MAX_BET_LAST_MIN_BASE, HOUSE_MAX_NET_LIABILITY_BASE, HOUSE_MAX_TOTAL_STAKES_BASE,
    HOUSE_SEED, MARKET_LEN, MARKET_SEED, MAX_QUESTION_LEN, MODE_HOUSE, MODE_PARIMUTUEL,
    POSITION_LEN, POSITION_LEN_V1, POSITION_SEED, SETTLEMENT_WINDOW_SECS, SIDE_NO, SIDE_YES,
    STATUS_CANCELLED, STATUS_OPEN, STATUS_RESOLVED, VAULT_SEED,
};

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum PredictionMarketInstruction {
    /// Create a market. Args: market id (u64), question, threshold in
    /// micro USD, close unix time, mode (0 parimutuel, 1 house).
    CreateMarket {
        id: u64,
        question: String,
        threshold_micro_usd: u64,
        close_ts: i64,
        mode: u8,
    },
    /// Bet on a side. Args: side (1 Yes, 2 No), amount in USDC base units (6 decimals).
    /// House mode takes two extra trailing accounts after rent: the Pyth
    /// price update account, then the HousePool token account.
    PlaceBet { side: u8, amount: u64 },
    /// Resolve with the Pyth SOL/USD price. No args.
    Resolve,
    /// Cancel after the 7-day grace period. No args.
    CancelStale,
    /// Claim winnings (resolved) or a refund (cancelled). No args.
    /// House mode takes an extra trailing account after the token
    /// program: the HousePool token account, the payout source.
    Claim,
    /// Cash out early, house mode only. Sell your position back to the
    /// house before close, at the current odds, minus a 5 percent cut.
    /// Accounts: bettor, market, position, house pool, bettor token
    /// account, token program, Pyth price update account. No args.
    CashOut,
    /// Create the HousePool token account, owned by the house PDA.
    /// Accounts: funder, pool account, mint, token program,
    /// SystemProgram, rent sysvar. No args.
    FundPool,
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
            mode,
        } => create_market(
            program_id,
            accounts,
            id,
            &question,
            threshold_micro_usd,
            close_ts,
            mode,
        ),
        PredictionMarketInstruction::PlaceBet { side, amount } => {
            place_bet(program_id, accounts, side, amount)
        }
        PredictionMarketInstruction::Resolve => resolve(program_id, accounts),
        PredictionMarketInstruction::CancelStale => cancel_stale(program_id, accounts),
        PredictionMarketInstruction::Claim => claim(program_id, accounts),
        PredictionMarketInstruction::CashOut => cash_out(program_id, accounts),
        PredictionMarketInstruction::FundPool => fund_pool(program_id, accounts),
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
    if data.len() < POSITION_LEN_V1 {
        return Err(ProgramError::InvalidAccountData);
    }
    // Old parimutuel positions are 90 bytes with no locked odds field.
    // Pad them to 94 bytes with zeros so they deserialize as a v2
    // position with locked_odds_milli 0.
    let position = if data.len() < POSITION_LEN {
        let mut padded = vec![0u8; POSITION_LEN];
        padded[..data.len()].copy_from_slice(&data);
        Position::try_from_slice(&padded).map_err(|_| ProgramError::InvalidAccountData)?
    } else {
        Position::try_from_slice(&data[..POSITION_LEN])
            .map_err(|_| ProgramError::InvalidAccountData)?
    };
    if position.discriminator != Position::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(position)
}

fn save_position(account: &AccountInfo, position: &Position) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    let bytes = borsh::to_vec(position).map_err(|_| ProgramError::InvalidAccountData)?;
    // Old 90 byte accounts can only hold the first 90 bytes, which is
    // the whole parimutuel layout. New accounts hold all 94.
    let n = std::cmp::min(data.len(), bytes.len());
    data[..n].copy_from_slice(&bytes[..n]);
    Ok(())
}

/// House authority PDA, seeds ["house"]. It is also the address of the
/// HousePool token account, and the token account owner.
fn house_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[HOUSE_SEED], program_id)
}

fn house_signer_seeds<'a>(bump: &'a [u8]) -> [&'a [u8]; 2] {
    [HOUSE_SEED, bump]
}

/// USDC balance of a token account, in base units.
fn token_balance(account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = account.try_borrow_data()?;
    let token = spl_token::state::Account::unpack(&data)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(token.amount)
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
    mode: u8,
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
    if mode != MODE_PARIMUTUEL && mode != MODE_HOUSE {
        return Err(PredictionMarketError::InvalidMode.into());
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
    market.set_mode(mode);
    save_market(market_account, &market)?;
    msg!(
        "Market created: {} closes at {}, threshold {} micro USD, mode {}",
        question,
        close_ts,
        threshold_micro_usd,
        mode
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
    // House mode only, trailing accounts: Pyth price update, HousePool.
    let price_update = iter.next();
    let house_pool = iter.next();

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

    // House mode: max bet, on chain odds, liability cap, pool solvency.
    // Parimutuel mode skips all of this, exactly as before.
    let mut locked_odds_milli: u32 = 0;
    let mut pool_account: Option<&AccountInfo> = None;
    if market.mode() == MODE_HOUSE {
        let time_left = market.close_ts - clock.unix_timestamp;
        let max_bet = if time_left < HOUSE_LAST_MIN_SECS {
            HOUSE_MAX_BET_LAST_MIN_BASE
        } else {
            HOUSE_MAX_BET_BASE
        };
        if amount > max_bet {
            return Err(PredictionMarketError::MaxBetExceeded.into());
        }
        if market.total_pot().saturating_add(amount) > HOUSE_MAX_TOTAL_STAKES_BASE {
            return Err(PredictionMarketError::HouseLiabilityExceeded.into());
        }
        let price_account = price_update.ok_or(PredictionMarketError::OracleFeedMismatch)?;
        let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
        let (house_pda, _bump) = house_pda(program_id);
        if *pool.key != house_pda {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        check_token_mint(pool, &crate::state::usdc_mint_devnet())?;
        let price_data = price_account.try_borrow_data()?;
        let price = validate_price_update(price_account.owner, &price_data, clock.unix_timestamp)?;
        let odds = house_odds_milli(
            price.price_micro_usd,
            market.threshold_micro_usd,
            time_left,
            market.total_yes,
            market.total_no,
            side,
        )?;
        locked_odds_milli = odds;
        // Liability cap: worst case net loss if this side wins must
        // stay under 20 USDC. With max bet 10 USDC, a 10 USDC bet at
        // 50.00x pays 500 USDC gross, so this cap, not the odds cap,
        // is what binds, and high odds bets are rejected unless the
        // stake is small enough to fit the cap.
        if market.net_loss_if_wins(side, amount, odds) > HOUSE_MAX_NET_LIABILITY_BASE {
            return Err(PredictionMarketError::HouseLiabilityExceeded.into());
        }
        // Pool solvency: after this stake lands in the pool, the pool
        // must cover the gross payout owed on the winning side.
        let new_liability = match side {
            SIDE_YES => market.yes_liability(),
            SIDE_NO => market.no_liability(),
            _ => 0,
        }
        .saturating_add(
            (amount as u128)
                .saturating_mul(odds as u128)
                .saturating_div(1000) as u64,
        );
        let pool_balance = token_balance(pool)?;
        if new_liability > pool_balance.saturating_add(amount) {
            return Err(PredictionMarketError::PoolInsufficient.into());
        }
        pool_account = Some(pool);
    } else if market.mode() != MODE_PARIMUTUEL {
        return Err(PredictionMarketError::InvalidMode.into());
    }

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

    let is_new = position_account.lamports() == 0;
    let mut position = if is_new {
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

    // In house mode the stake goes to the HousePool. Losing stakes
    // stay in the pool and fund future winner payouts and house
    // profit. In parimutuel mode the stake goes to the market vault
    // and winners split the pot, exactly as before.
    let stake_destination = if market.mode() == MODE_HOUSE {
        pool_account.ok_or(PredictionMarketError::PoolInsufficient)?
    } else {
        vault_account
    };
    // transfer_checked needs a mint account, which PlaceBet does not pass
    // in, and the old code passed the token program as the authority.
    // Use plain transfer instead. The mint is already checked above
    // with check_token_mint on both token accounts, so this is safe.
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            bettor_token_account.key,
            stake_destination.key,
            bettor.key,
            &[],
            amount,
        )?,
        &[
            bettor_token_account.clone(),
            stake_destination.clone(),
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
        if market.mode() == MODE_HOUSE {
            let payout = (amount as u128)
                .saturating_mul(locked_odds_milli as u128)
                .saturating_div(1000) as u64;
            market.set_yes_liability(
                market
                    .yes_liability()
                    .checked_add(payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        }
    } else {
        market.total_no = market
            .total_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        position.amount_no = position
            .amount_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        if market.mode() == MODE_HOUSE {
            let payout = (amount as u128)
                .saturating_mul(locked_odds_milli as u128)
                .saturating_div(1000) as u64;
            market.set_no_liability(
                market
                    .no_liability()
                    .checked_add(payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        }
    }
    if market.mode() == MODE_HOUSE {
        // Lock the odds, weighted average if adding to an existing
        // position placed at different odds, so the payout is always
        // total stake x average locked odds.
        let old_stake = position.stake().saturating_sub(amount);
        let new_locked = if old_stake == 0 {
            locked_odds_milli
        } else {
            ((old_stake as u128)
                .saturating_mul(position.locked_odds_milli as u128)
                .saturating_add((amount as u128).saturating_mul(locked_odds_milli as u128))
                .saturating_div(position.stake() as u128)) as u32
        };
        position.locked_odds_milli = new_locked;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    msg!(
        "Bet placed: side {} amount {} locked odds {} milli",
        side,
        amount,
        position.locked_odds_milli
    );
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

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    // House mode only, trailing account: the HousePool token account.
    let house_pool = iter.next();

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
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(vault_account, &crate::state::usdc_mint_devnet())?;

    // House mode: payout is stake x locked odds from the pool, loser
    // gets 0. Losing stakes stay in the pool, they fund future winner
    // payouts and house profit. A market with no bets on the winning
    // side is a house profit, not a stuck pot: the house pays nobody
    // and keeps every stake already in the pool.
    // Parimutuel mode: winners split the pot from the vault, and a
    // resolved market with no bets on the winning side refunds every
    // bettor in full, so the pot can never get stuck.
    let payout = if market.mode() == MODE_HOUSE {
        let payout = house_claim_payout(
            market.status,
            position.side,
            market.winning_side,
            position.stake(),
            position.locked_odds_milli,
        )?;
        let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
        let (house_pda, _house_bump) = house_pda(program_id);
        if *pool.key != house_pda {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        check_token_mint(pool, &crate::state::usdc_mint_devnet())?;
        if payout > token_balance(pool)? {
            return Err(PredictionMarketError::PoolInsufficient.into());
        }
        payout
    } else {
        claim_payout(
            market.status,
            position.side,
            market.winning_side,
            position.stake(),
            market.total_winning(),
            market.total_pot(),
        )?
    };

    position.claimed = 1;
    if payout > 0 {
        if market.mode() == MODE_HOUSE {
            let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
            let (_house_pda, house_bump) = house_pda(program_id);
            let bump = [house_bump];
            let seeds = house_signer_seeds(&bump);
            invoke_signed(
                &spl_token::instruction::transfer(
                    &spl_token::id(),
                    pool.key,
                    bettor_token_account.key,
                    pool.key,
                    &[],
                    payout,
                )?,
                &[
                    pool.clone(),
                    bettor_token_account.clone(),
                    pool.clone(),
                ],
                &[&seeds[..]],
            )?;
        } else {
            let id = market.market_id();
            let id_bytes = id.to_le_bytes();
            let bump = [market.market_bump];
            let seeds = market_signer_seeds(&market.creator, &id_bytes, &bump);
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
        }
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

fn cash_out(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let price_update = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    if market.mode() != MODE_HOUSE {
        return Err(PredictionMarketError::InvalidMode.into());
    }
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if position.is_claimed() {
        return Err(PredictionMarketError::AlreadyClaimed.into());
    }
    let clock = Clock::get()?;
    if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    // Current odds, computed on chain from the live Pyth price, time
    // left and money flow, same formula as PlaceBet. The frontend
    // shows the same number, but the program never trusts it.
    let price_data = price_update.try_borrow_data()?;
    let price = validate_price_update(price_update.owner, &price_data, clock.unix_timestamp)?;
    let time_left = market.close_ts - clock.unix_timestamp;
    let current_odds = house_odds_milli(
        price.price_micro_usd,
        market.threshold_micro_usd,
        time_left,
        market.total_yes,
        market.total_no,
        position.side,
    )?;
    let payout = cashout_payout(position.stake(), position.locked_odds_milli, current_odds)?;
    if payout > token_balance(pool_account)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // Remove this position's liability and stake from the market, so
    // the liability cap for later bets is computed on what is left.
    let gross = position.house_payout();
    if position.side == SIDE_YES {
        market.total_yes = market.total_yes.saturating_sub(position.stake());
        market.set_yes_liability(market.yes_liability().saturating_sub(gross));
    } else {
        market.total_no = market.total_no.saturating_sub(position.stake());
        market.set_no_liability(market.no_liability().saturating_sub(gross));
    }
    position.claimed = 1;
    if payout > 0 {
        let bump = [house_bump];
        let seeds = house_signer_seeds(&bump);
        invoke_signed(
            &spl_token::instruction::transfer(
                &spl_token::id(),
                pool_account.key,
                bettor_token_account.key,
                pool_account.key,
                &[],
                payout,
            )?,
            &[
                pool_account.clone(),
                bettor_token_account.clone(),
                pool_account.clone(),
            ],
            &[&seeds[..]],
        )?;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    msg!(
        "Cash out paid {} base units to {} at current odds {} milli",
        payout,
        bettor.key,
        current_odds
    );
    Ok(())
}

fn fund_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let funder = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let rent_account = next_account_info(iter)?;

    if !funder.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *mint_account.key != crate::state::usdc_mint_devnet() {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    if pool_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let bump = [house_bump];
    let seeds: [&[u8]; 2] = [HOUSE_SEED, &bump];
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(spl_token::state::Account::LEN);
    invoke_signed(
        &system_instruction::create_account(
            funder.key,
            pool_account.key,
            lamports,
            spl_token::state::Account::LEN as u64,
            &spl_token::id(),
        ),
        &[
            funder.clone(),
            pool_account.clone(),
            system_program.clone(),
        ],
        &[&seeds[..]],
    )?;
    invoke(
        &spl_token::instruction::initialize_account(
            &spl_token::id(),
            pool_account.key,
            mint_account.key,
            &house_pda,
        )?,
        &[
            pool_account.clone(),
            mint_account.clone(),
            pool_account.clone(),
            rent_account.clone(),
        ],
    )?;
    msg!("HousePool created at {}", pool_account.key);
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
            mode: 1,
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b.len(), 62);
        assert_eq!(b[0], 0);
        assert_eq!(&b[1..9], &1997988u64.to_le_bytes());
        assert_eq!(&b[9..13], &32u32.to_le_bytes());
        assert_eq!(b[61], 1);
    }
}
