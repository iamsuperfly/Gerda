//! Instruction handlers (native Solana program, no Anchor).
//!
//! Eleven instructions: CreateMarket, PlaceBet, Resolve, CancelStale,
//! Claim, CashOut, FundPool, PlaceMultiBet, ClaimMulti, CashOutMulti,
//! WithdrawPool. Account order for each instruction is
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
    cashout_payout, claim_payout, combined_odds_milli, combined_odds_raw_milli,
    house_claim_payout, house_odds_milli, multi_capped_payout, multi_cashout_payout,
    multi_claim_outcome, validate_price_update, validate_price_update_with_max_age,
    MultiClaimOutcome,
};
use crate::state::{
    Market, MultiBet, MultiLeg, Position, HOUSE_LAST_MIN_SECS, HOUSE_MAX_BET_BASE,
    HOUSE_MAX_BET_LAST_MIN_BASE, HOUSE_MAX_PAYOUT_BASE,
    HOUSE_SEED, MARKET_LEN, MARKET_SEED, MAX_CASHOUT_PRICE_AGE_SECS,
    MAX_QUESTION_LEN, MODE_HOUSE, MODE_PARIMUTUEL,
    MULTI_BET_LEN, MULTI_LEG_LOST, MULTI_LEG_VOID, MULTI_LEG_WON,
    MULTI_MAX_LEGS, MULTI_MAX_STAKE_BASE, MULTI_MIN_LEGS,
    MULTI_MIN_STAKE_BASE, MULTI_SEED, MULTI_STATUS_CASHED_OUT, MULTI_STATUS_CLAIMED,
    feed_id_for_market_id,
    MULTI_STATUS_LOST, MULTI_STATUS_OPEN, MULTI_STATUS_REFUNDED, POSITION_LEN,
    POSITION_LEN_V1, POSITION_SEED, SETTLEMENT_WINDOW_SECS, SIDE_NO, SIDE_YES,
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
    /// Resolve with the Pyth price of the market asset. No args.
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
    /// Place a multi bet (accumulator). Args: slip id (u64), stake
    /// in USDC base units, legs as a list of (market, side).
    /// One slip, one stake, combined odds multiply, max payout
    /// 100 USDC. House mode only, all legs must be on open house
    /// markets. Accounts: bettor, multi PDA, bettor token account,
    /// HousePool, token program, SystemProgram, rent, then one
    /// Pyth price update account per leg, in leg order, then one
    /// market account per leg, in leg order. One price account
    /// per leg is what lets a slip mix SOL, ETH and BTC legs: each
    /// leg is priced against its own asset price, checked
    /// against that leg market's stored feed id.
    PlaceMultiBet {
        id: u64,
        stake: u64,
        legs: Vec<MultiLegArg>,
    },
    /// Claim a multi bet. Pays the capped payout from the pool
    /// only if every leg won. A lost leg marks the slip lost and
    /// pays nothing. All legs void refunds the stake. A leg on a
    /// cancelled market is void and removed from the maths.
    /// Accounts: bettor, multi PDA, HousePool, bettor token
    /// account, token program, then one market account per leg.
    ClaimMulti,
    /// Cash out a multi bet early, house mode only, while every
    /// leg market is still open. The house buys the whole slip
    /// back at the current combined odds, minus a 5 percent cut.
    /// Accounts: bettor, multi PDA, HousePool, bettor token
    /// account, token program, then one Pyth price update
    /// account per leg, in leg order, then one market account
    /// per leg. No args.
    CashOutMulti,
    /// Withdraw USDC from the HousePool to a destination token
    /// account. Only the program upgrade authority can call it,
    /// verified against the ProgramData account passed in.
    /// Args: amount in USDC base units, 0 means withdraw the
    /// whole pool balance. Emergency evacuation only, it is not
    /// a payout path and it never touches market totals.
    /// Accounts: authority (signer), HousePool, destination
    /// token account, token program, ProgramData account.
    WithdrawPool { amount: u64 },
}

/// One leg of a multi bet as passed in the PlaceMultiBet data:
/// the market and the side. The odds are computed on chain, never
/// taken from the caller.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiLegArg {
    pub market: Pubkey,
    pub side: u8,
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
        PredictionMarketInstruction::PlaceMultiBet { id, stake, legs } => {
            place_multi_bet(program_id, accounts, id, stake, legs)
        }
        PredictionMarketInstruction::ClaimMulti => claim_multi(program_id, accounts),
        PredictionMarketInstruction::CashOutMulti => cash_out_multi(program_id, accounts),
        PredictionMarketInstruction::WithdrawPool { amount } => {
            withdraw_pool(program_id, accounts, amount)
        }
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

fn load_multi(account: &AccountInfo) -> Result<MultiBet, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < MULTI_BET_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let multi = MultiBet::try_from_slice(&data[..MULTI_BET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if multi.discriminator != MultiBet::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(multi)
}

fn save_multi(account: &AccountInfo, multi: &MultiBet) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    multi
        .serialize(&mut &mut data[..MULTI_BET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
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

    // The feed id follows the market id: ETH series bases
    // 11000000 to 18000000 get the ETH feed, BTC series bases
    // 21000000 to 28000000 get the BTC feed, everything else
    // gets SOL, the old behaviour. The feed id is stored on
    // the market, offset 208, 32 bytes, and every price check
    // after creation reads it from there, never a fixed value.
    // No instruction change, no market size change.
    let mut market = Market::new(
        *creator.key,
        question,
        threshold_micro_usd,
        close_ts,
        market_bump,
        vault_bump,
        feed_id_for_market_id(id),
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

    // House mode: max bet, on chain odds, pool solvency. Parimutuel
    // mode skips all of this, exactly as before. The only safety is
    // the 100 USDC payout cap, decided 4 Dec 2026: there is no per
    // market net liability cap and no per market total stakes cap.
    // A bet is refused only if the pool cannot cover its capped
    // payout after the stake lands in the pool.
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
        let price_account = price_update.ok_or(PredictionMarketError::OracleFeedMismatch)?;
        let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
        let (house_pda, _bump) = house_pda(program_id);
        if *pool.key != house_pda {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        check_token_mint(pool, &crate::state::usdc_mint_devnet())?;
        let price_data = price_account.try_borrow_data()?;
        let price = validate_price_update(price_account.owner, &price_data, clock.unix_timestamp, &market.feed_id)?;
        let odds = house_odds_milli(
            price.price_micro_usd,
            market.threshold_micro_usd,
            time_left,
            market.total_yes,
            market.total_no,
            side,
            &market.feed_id,
        )?;
        locked_odds_milli = odds;
        // Pool solvency, on the capped payout only: after this stake
        // lands in the pool, the pool must cover the capped payouts
        // owed on the winning side. A 5 USDC bet at 50x owes 100
        // capped, not 250, so that is what the pool must cover.
        let capped_payout = std::cmp::min(
            (amount as u128)
                .saturating_mul(odds as u128)
                .saturating_div(1000) as u64,
            HOUSE_MAX_PAYOUT_BASE,
        );
        let new_liability = match side {
            SIDE_YES => market.yes_liability(),
            SIDE_NO => market.no_liability(),
            _ => 0,
        }
        .saturating_add(capped_payout);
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
            let payout = std::cmp::min(
                (amount as u128)
                    .saturating_mul(locked_odds_milli as u128)
                    .saturating_div(1000) as u64,
                HOUSE_MAX_PAYOUT_BASE,
            );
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
            let payout = std::cmp::min(
                (amount as u128)
                    .saturating_mul(locked_odds_milli as u128)
                    .saturating_div(1000) as u64,
                HOUSE_MAX_PAYOUT_BASE,
            );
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
    let price = validate_price_update(price_update.owner, &price_data, clock.unix_timestamp, &market.feed_id)?;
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
    // Cash out v2, 5 Dec 2026: the bettor's own stake is excluded
    // from the money flow totals before pricing. Locked odds were
    // set before that stake landed, so pricing current odds with
    // it in would pay the bettor for moving the market with their
    // own bet. In an empty market that paid 6.17 USDC back on a
    // 5 USDC stake at once, with no price move. Excluded, locked
    // equals current when nothing moved, and immediate cash out
    // is 0.95 x stake, never more.
    // Cash out v3, 5 Dec 2026: the price for a cash out must be
    // at most 120 seconds old, per asset. The 600 second resolve
    // limit is far too lax for a live price trade: an ETH push
    // feed went 246 seconds between publishes the same day and
    // the jump after it made a cash out preview wrong by 68
    // percent. A stale price fails here with CashoutPriceStale,
    // cash out is paused, never priced on a stale figure.
    let price_data = price_update.try_borrow_data()?;
    let price = validate_price_update_with_max_age(price_update.owner, &price_data, clock.unix_timestamp, &market.feed_id, MAX_CASHOUT_PRICE_AGE_SECS)?;
    let time_left = market.close_ts - clock.unix_timestamp;
    let total_yes_ex = if position.side == SIDE_YES {
        market.total_yes.saturating_sub(position.stake())
    } else {
        market.total_yes
    };
    let total_no_ex = if position.side == SIDE_NO {
        market.total_no.saturating_sub(position.stake())
    } else {
        market.total_no
    };
    let current_odds = house_odds_milli(
        price.price_micro_usd,
        market.threshold_micro_usd,
        time_left,
        total_yes_ex,
        total_no_ex,
        position.side,
        &market.feed_id,
    )?;
    // Cash out v3: a single bet has no won legs, so the cash
    // out is capped at 0.95 x stake, won product 1000. A single
    // can never profit from a cash out, the win comes from the
    // claim at resolve.
    let payout = cashout_payout(position.stake(), position.locked_odds_milli, current_odds, 1000)?;
    if payout > token_balance(pool_account)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // Remove this position's capped payout and stake from the market,
    // so the pool solvency check for later bets is computed on what
    // is left. There is no liability cap any more.
    let gross = std::cmp::min(position.house_payout(), HOUSE_MAX_PAYOUT_BASE);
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

/// Withdraw USDC from the HousePool. Only the program upgrade
/// authority can call it. The authority is read from the
/// ProgramData account passed in, never from a caller supplied
/// pubkey, so a leaked deploy key stops working the moment the
/// upgrade authority is transferred to a new wallet. Amount 0
/// means the whole pool balance. The pool token account is the
/// house PDA itself, so the transfer is signed with the house
/// seeds, exactly like a claim payout.
fn withdraw_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    amount: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let destination = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let program_data = next_account_info(iter)?;

    if !authority.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(destination, &crate::state::usdc_mint_devnet())?;
    // The ProgramData account for this program is the PDA derived
    // from the program id under the BPF loader upgradeable program.
    // It must be owned by that loader, and its stored upgrade
    // authority (bytes 13..45, option byte 1 at offset 12) must
    // be the signer. Any other account fails here.
    let (expected_pda, _) = Pubkey::find_program_address(
        &[program_id.as_ref()],
        &solana_program::bpf_loader_upgradeable::id(),
    );
    if *program_data.key != expected_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *program_data.owner != solana_program::bpf_loader_upgradeable::id() {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let data = program_data.try_borrow_data()?;
    if data.len() < 45 || data[12] != 1 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let stored = Pubkey::new_from_array(data[13..45].try_into().unwrap());
    if stored != *authority.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    drop(data);
    let balance = token_balance(pool_account)?;
    let payout = if amount == 0 { balance } else { amount };
    if payout == 0 || payout > balance {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }
    let bump = [house_bump];
    let seeds = house_signer_seeds(&bump);
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            pool_account.key,
            destination.key,
            pool_account.key,
            &[],
            payout,
        )?,
        &[
            pool_account.clone(),
            destination.clone(),
            pool_account.clone(),
        ],
        &[&seeds[..]],
    )?;
    msg!(
        "HousePool withdrew {} base units to {}",
        payout,
        destination.key
    );
    Ok(())
}

/// Release one multi bet's capped payout from a leg market: the stake
/// leaves the market totals and the capped payout leaves the winning
/// side liability. Used when a slip is lost or cashed out, so a dead
/// slip stops counting toward the pool solvency check on markets
/// that are still open. Saturating, so a market that already settled
/// is untouched in practice: its totals are history, no new bets
/// can land on it.
fn release_multi_leg(market: &mut Market, side: u8, stake: u64, capped_payout: u64) {
    if side == SIDE_YES {
        market.total_yes = market.total_yes.saturating_sub(stake);
        market.set_yes_liability(market.yes_liability().saturating_sub(capped_payout));
    } else {
        market.total_no = market.total_no.saturating_sub(stake);
        market.set_no_liability(market.no_liability().saturating_sub(capped_payout));
    }
}

fn place_multi_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    id: u64,
    stake: u64,
    legs: Vec<MultiLegArg>,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    // One Pyth price update account per leg, in leg order, then
    // one market account per leg, in leg order. Each leg is
    // priced against its own asset price, checked against that
    // leg market's stored feed id, so a slip can mix SOL and
    // ETH and BTC legs. Two legs on the same asset pass the same price
    // account twice, which is fine, it is read only.
    let rest: &[AccountInfo] = iter.as_slice();
    let price_accounts: &[AccountInfo] = &rest[..legs.len().min(rest.len())];
    let market_accounts: &[AccountInfo] = if rest.len() > legs.len() {
        &rest[legs.len()..]
    } else {
        &[]
    };

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if legs.len() < MULTI_MIN_LEGS || legs.len() > MULTI_MAX_LEGS {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    if stake < MULTI_MIN_STAKE_BASE || stake > MULTI_MAX_STAKE_BASE {
        return Err(PredictionMarketError::MultiStakeExceeded.into());
    }
    if price_accounts.len() != legs.len() || market_accounts.len() != legs.len() {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    for leg in &legs {
        if leg.side != SIDE_YES && leg.side != SIDE_NO {
            return Err(PredictionMarketError::InvalidSide.into());
        }
    }
    // One pick per market: the same market twice, even on opposite
    // sides, is not allowed in one slip.
    for i in 0..legs.len() {
        for j in (i + 1)..legs.len() {
            if legs[i].market == legs[j].market {
                return Err(PredictionMarketError::DuplicateMarket.into());
            }
        }
    }
    let (multi_pda, multi_bump) = Pubkey::find_program_address(
        &[MULTI_SEED, bettor.key.as_ref(), &id.to_le_bytes()],
        program_id,
    );
    if multi_pda != *multi_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda_key, _house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    let clock = Clock::get()?;

    // Pass 1: load every leg market and lock its odds on chain.
    // All legs must be on open house markets. The odds come from
    // the live price of each leg's own asset, each market's own
    // threshold, time left and money flow, exactly like a single
    // house bet. The price is validated against the leg market's
    // stored feed id before any funds move, so an ETH or BTC leg can
    // never be priced with a SOL price, or the other way round.
    let mut markets: Vec<Market> = Vec::with_capacity(legs.len());
    let mut leg_odds: Vec<u32> = Vec::with_capacity(legs.len());
    for (i, leg) in legs.iter().enumerate() {
        if *market_accounts[i].key != leg.market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = load_market(&market_accounts[i])?;
        if market.mode() != MODE_HOUSE {
            return Err(PredictionMarketError::InvalidMode.into());
        }
        if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
            return Err(PredictionMarketError::MarketNotOpen.into());
        }
        let price_account = &price_accounts[i];
        let price_data = price_account.try_borrow_data()?;
        let price = validate_price_update(price_account.owner, &price_data, clock.unix_timestamp, &market.feed_id)?;
        let time_left = market.close_ts - clock.unix_timestamp;
        let odds = house_odds_milli(
            price.price_micro_usd,
            market.threshold_micro_usd,
            time_left,
            market.total_yes,
            market.total_no,
            leg.side,
            &market.feed_id,
        )?;
        leg_odds.push(odds);
        markets.push(market);
    }

    // Combined odds multiply, payout is capped at 100 USDC, the
    // only safety. A slip that would pay 250 USDC pays 100 capped.
    let combined = combined_odds_milli(&leg_odds);
    let capped_payout = multi_capped_payout(stake, &leg_odds);

    // Cash out v3, 5 Dec 2026: a slip whose uncapped combined
    // odds are over 100x has no legal stake, the useful max
    // stake 100 divided by combined falls below the 1 USDC
    // minimum. The frontend gate used preview odds from when
    // legs were added, the program locks live odds at placement,
    // they diverged, and a 2961x slip placed on 5 Dec 2026
    // after the cap fix was live. This check is on the locked
    // odds, so it cannot be bypassed from the frontend. A
    // combined of exactly 100x still fits a 1 USDC stake.
    if combined_odds_raw_milli(&leg_odds) > 100_000 {
        return Err(PredictionMarketError::MultiCombinedOddsTooHigh.into());
    }

    // The only house check left is pool solvency: the capped payout
    // must fit in the pool after this stake lands in it. There is
    // no per market net liability cap and no per market total
    // stakes cap. A failed check refuses the slip before any funds
    // move.
    let pool_balance = token_balance(pool_account)?;
    if capped_payout > pool_balance.saturating_add(stake) {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // The stake goes to the HousePool once, not once per leg.
    // Losing stakes stay in the pool and fund future payouts.
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            bettor_token_account.key,
            pool_account.key,
            bettor.key,
            &[],
            stake,
        )?,
        &[
            bettor_token_account.clone(),
            pool_account.clone(),
            bettor.clone(),
        ],
    )?;

    // Each leg market carries the slip's stake in its totals, for
    // money flow, and the capped payout in its winning side
    // liability, so later bets see the slip's risk. A slip that
    // wins pays once, from the pool, not once per leg market.
    for (i, market) in markets.iter_mut().enumerate() {
        if legs[i].side == SIDE_YES {
            market.total_yes = market
                .total_yes
                .checked_add(stake)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?;
            market.set_yes_liability(
                market
                    .yes_liability()
                    .checked_add(capped_payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        } else {
            market.total_no = market
                .total_no
                .checked_add(stake)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?;
            market.set_no_liability(
                market
                    .no_liability()
                    .checked_add(capped_payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        }
        save_market(&market_accounts[i], market)?;
    }

    let id_bytes = id.to_le_bytes();
    let bump = [multi_bump];
    let seeds: [&[u8]; 4] = [MULTI_SEED, bettor.key.as_ref(), &id_bytes, &bump];
    create_pda_account(
        bettor,
        multi_account,
        system_program,
        program_id,
        &seeds,
        MULTI_BET_LEN,
    )?;
    let mut stored_legs = [
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
    ];
    for (i, leg) in legs.iter().enumerate() {
        stored_legs[i] = MultiLeg::new(leg.market, leg.side, leg_odds[i]);
    }
    let multi = MultiBet::new(
        *bettor.key,
        stake,
        combined,
        capped_payout,
        stored_legs,
        legs.len() as u8,
    );
    save_multi(multi_account, &multi)?;
    msg!(
        "Multi bet placed: {} legs stake {} combined odds {} milli capped payout {}",
        legs.len(),
        stake,
        combined,
        capped_payout
    );
    Ok(())
}

fn claim_multi(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let market_accounts: &[AccountInfo] = iter.as_slice();

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut multi = load_multi(multi_account)?;
    if multi.owner != *bettor.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi.status != MULTI_STATUS_OPEN {
        return Err(PredictionMarketError::MultiAlreadySettled.into());
    }
    if market_accounts.len() != multi.leg_count as usize {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    let (house_pda_key, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    // Read every leg result from its market. A leg market that is
    // still open means the slip is not ready: resolve only happens
    // when the last leg closes. A cancelled leg market is void.
    let mut markets: Vec<Market> = Vec::with_capacity(multi.leg_count as usize);
    for i in 0..multi.leg_count as usize {
        let leg_market = multi.legs[i].market;
        let leg_side = multi.legs[i].side;
        if *market_accounts[i].key != leg_market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = load_market(&market_accounts[i])?;
        match market.status {
            STATUS_OPEN => return Err(PredictionMarketError::MultiNotClaimable.into()),
            STATUS_RESOLVED => {
                multi.legs[i].result = if market.winning_side == leg_side {
                    MULTI_LEG_WON
                } else {
                    MULTI_LEG_LOST
                };
            }
            STATUS_CANCELLED => {
                multi.legs[i].result = MULTI_LEG_VOID;
            }
            _ => return Err(PredictionMarketError::MarketNotOpen.into()),
        }
        markets.push(market);
    }
    let leg_states: Vec<(u32, u8)> = multi
        .legs()
        .iter()
        .map(|l| (l.locked_odds_milli, l.result))
        .collect();
    match multi_claim_outcome(multi.stake, &leg_states) {
        MultiClaimOutcome::NotReady => Err(PredictionMarketError::MultiNotClaimable.into()),
        MultiClaimOutcome::Lost => {
            // First loss ends the slip. No payout, the stake stays
            // in the pool, and the slip's risk is released from
            // every leg market so it stops blocking later bets.
            multi.status = MULTI_STATUS_LOST;
            for (i, market) in markets.iter_mut().enumerate() {
                let leg = &multi.legs[i];
                release_multi_leg(market, leg.side, multi.stake, multi.capped_payout);
                save_market(&market_accounts[i], market)?;
            }
            save_multi(multi_account, &multi)?;
            msg!("Multi bet lost, no payout");
            Ok(())
        }
        MultiClaimOutcome::Won(payout) => {
            if payout > token_balance(pool_account)? {
                return Err(PredictionMarketError::PoolInsufficient.into());
            }
            multi.status = MULTI_STATUS_CLAIMED;
            save_multi(multi_account, &multi)?;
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
            msg!("Multi bet claimed {} base units", payout);
            Ok(())
        }
        MultiClaimOutcome::Refunded(amount) => {
            // Every leg void: the full stake comes back.
            if amount > token_balance(pool_account)? {
                return Err(PredictionMarketError::PoolInsufficient.into());
            }
            multi.status = MULTI_STATUS_REFUNDED;
            save_multi(multi_account, &multi)?;
            if amount > 0 {
                let bump = [house_bump];
                let seeds = house_signer_seeds(&bump);
                invoke_signed(
                    &spl_token::instruction::transfer(
                        &spl_token::id(),
                        pool_account.key,
                        bettor_token_account.key,
                        pool_account.key,
                        &[],
                        amount,
                    )?,
                    &[
                        pool_account.clone(),
                        bettor_token_account.clone(),
                        pool_account.clone(),
                    ],
                    &[&seeds[..]],
                )?;
            }
            msg!("Multi bet refunded {} base units, all legs void", amount);
            Ok(())
        }
    }
}

fn cash_out_multi(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    // One Pyth price update account per leg, in leg order, then
    // one market account per leg. The split needs the leg count,
    // which is read from the multi account below, before the
    // count check. Each open leg is priced against its own asset
    // price, checked against that leg market's stored feed id,
    // so a mixed SOL, ETH and BTC slip cashes out correctly. Two legs
    // on the same asset pass the same price account twice, which
    // is fine, it is read only.
    let rest: &[AccountInfo] = iter.as_slice();

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut multi = load_multi(multi_account)?;
    if multi.owner != *bettor.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi.status != MULTI_STATUS_OPEN {
        return Err(PredictionMarketError::MultiAlreadySettled.into());
    }
    let leg_count = multi.leg_count as usize;
    let price_accounts: &[AccountInfo] = &rest[..leg_count.min(rest.len())];
    let market_accounts: &[AccountInfo] = if rest.len() > leg_count {
        &rest[leg_count..]
    } else {
        &[]
    };
    if price_accounts.len() != leg_count || market_accounts.len() != leg_count {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    let (house_pda_key, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    let clock = Clock::get()?;

    // Cash out v2, 5 Dec 2026: cash out is allowed after some legs
    // have won, not only while every leg market is still open.
    // A leg whose market resolved and won counts 1.00x in current
    // odds, its win is banked and its locked odds stay in the
    // locked combined product. A leg whose market was cancelled
    // is void and counts 1.00x in both products, it is removed
    // from the payout maths, exactly as in claim_multi. A leg
    // whose market resolved and lost ends the slip, no cash out.
    // Only still open legs are priced live, with the slip's own
    // stake excluded from that market's money flow totals, the
    // same flow fix as a single cash out. The program never
    // trusts odds the caller sends.
    let mut markets: Vec<Market> = Vec::with_capacity(multi.leg_count as usize);
    let mut current_odds: Vec<u32> = Vec::with_capacity(multi.leg_count as usize);
    let mut locked_cashout_odds: Vec<u32> = Vec::with_capacity(multi.leg_count as usize);
    for i in 0..multi.leg_count as usize {
        // Copy the leg fields first: the loop writes the leg
        // result back into multi, so it cannot also hold a
        // borrow on multi.legs() at the same time.
        let leg_market = multi.legs[i].market;
        let leg_side = multi.legs[i].side;
        let leg_locked_odds_milli = multi.legs[i].locked_odds_milli;
        if *market_accounts[i].key != leg_market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = load_market(&market_accounts[i])?;
        match market.status {
            STATUS_RESOLVED => {
                if market.winning_side == leg_side {
                    multi.legs[i].result = MULTI_LEG_WON;
                    current_odds.push(1000);
                    locked_cashout_odds.push(leg_locked_odds_milli);
                } else {
                    return Err(PredictionMarketError::MultiNotClaimable.into());
                }
            }
            STATUS_CANCELLED => {
                multi.legs[i].result = MULTI_LEG_VOID;
                current_odds.push(1000);
            }
            STATUS_OPEN => {
                if clock.unix_timestamp >= market.close_ts {
                    return Err(PredictionMarketError::MarketNotOpen.into());
                }
                // Each open leg is priced against its own asset:
                // the price account at the same index, validated
                // against this leg market's stored feed id.
                // Cash out v3, 5 Dec 2026: the price for a cash
                // out must be at most 120 seconds old, per leg
                // asset. A stale price fails with
                // CashoutPriceStale, the whole slip waits, it is
                // never priced on a stale figure. Resolved legs
                // need no price, they are already settled.
                let price_account = &price_accounts[i];
                let price_data = price_account.try_borrow_data()?;
                let price = validate_price_update_with_max_age(price_account.owner, &price_data, clock.unix_timestamp, &market.feed_id, MAX_CASHOUT_PRICE_AGE_SECS)?;
                let time_left = market.close_ts - clock.unix_timestamp;
                let total_yes_ex = if leg_side == SIDE_YES {
                    market.total_yes.saturating_sub(multi.stake)
                } else {
                    market.total_yes
                };
                let total_no_ex = if leg_side == SIDE_NO {
                    market.total_no.saturating_sub(multi.stake)
                } else {
                    market.total_no
                };
                let odds = house_odds_milli(
                    price.price_micro_usd,
                    market.threshold_micro_usd,
                    time_left,
                    total_yes_ex,
                    total_no_ex,
                    leg_side,
                    &market.feed_id,
                )?;
                current_odds.push(odds);
                locked_cashout_odds.push(leg_locked_odds_milli);
            }
            _ => return Err(PredictionMarketError::MarketNotOpen.into()),
        }
        markets.push(market);
    }
    let locked_combined = combined_odds_raw_milli(&locked_cashout_odds);
    let current_combined = combined_odds_raw_milli(&current_odds);
    let capped_cashout = multi_capped_payout(multi.stake, &locked_cashout_odds);
    // Cash out v3, 5 Dec 2026: the won product is the raw milli
    // product of the locked odds of the legs that already won,
    // 1000 when none have won. The cash out is capped at 0.95 x
    // stake x the won legs, so with no leg won it pays at most
    // 0.95 x stake, and the open legs cannot lift it past that
    // until they win too. Void legs are already out of both
    // products, they add nothing to the won product.
    let won_odds: Vec<u32> = multi
        .legs()
        .iter()
        .filter(|l| l.result == MULTI_LEG_WON)
        .map(|l| l.locked_odds_milli)
        .collect();
    let won_combined = if won_odds.is_empty() {
        1000
    } else {
        combined_odds_raw_milli(&won_odds)
    };
    let payout = multi_cashout_payout(
        multi.stake,
        locked_combined,
        current_combined,
        capped_cashout,
        won_combined,
    )?;
    if payout > token_balance(pool_account)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // The slip is gone: release its stake and its capped payout
    // from every leg market, so later bets price on what is left.
    for (i, market) in markets.iter_mut().enumerate() {
        let leg = &multi.legs[i];
        release_multi_leg(market, leg.side, multi.stake, multi.capped_payout);
        save_market(&market_accounts[i], market)?;
    }
    multi.status = MULTI_STATUS_CASHED_OUT;
    save_multi(multi_account, &multi)?;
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
    msg!("Multi bet cashed out {} base units", payout);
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

    #[test]
    fn place_multi_bet_borsh_layout() {
        // Discriminant 7, id u64, stake u64, vec len u32, then
        // one leg per 33 bytes: market pubkey 32, side 1.
        let market_a = Pubkey::new_unique();
        let market_b = Pubkey::new_unique();
        let ix = PredictionMarketInstruction::PlaceMultiBet {
            id: 1796400000000,
            stake: 5_000_000,
            legs: vec![
                MultiLegArg {
                    market: market_a,
                    side: 1,
                },
                MultiLegArg {
                    market: market_b,
                    side: 2,
                },
            ],
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b.len(), 1 + 8 + 8 + 4 + 2 * 33);
        assert_eq!(b[0], 7);
        assert_eq!(&b[1..9], &1796400000000u64.to_le_bytes());
        assert_eq!(&b[9..17], &5_000_000u64.to_le_bytes());
        assert_eq!(&b[17..21], &2u32.to_le_bytes());
        assert_eq!(&b[21..53], market_a.as_ref());
        assert_eq!(b[53], 1);
        assert_eq!(&b[54..86], market_b.as_ref());
        assert_eq!(b[86], 2);
        let claim = borsh::to_vec(&PredictionMarketInstruction::ClaimMulti).unwrap();
        assert_eq!(claim, vec![8u8]);
        let cashout = borsh::to_vec(&PredictionMarketInstruction::CashOutMulti).unwrap();
        assert_eq!(cashout, vec![9u8]);
    }

    #[test]
    fn withdraw_pool_borsh_layout() {
        // Discriminant 10, amount u64. Amount 0 means the whole pool.
        let ix = PredictionMarketInstruction::WithdrawPool { amount: 0 };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b, vec![10u8, 0, 0, 0, 0, 0, 0, 0, 0]);
        let ix = PredictionMarketInstruction::WithdrawPool {
            amount: 171_759_347,
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b[0], 10);
        assert_eq!(&b[1..9], &171_759_347u64.to_le_bytes());
    }
}
