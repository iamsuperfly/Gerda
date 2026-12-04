//! Solana prediction market program.
//!
//! Yes/no USDC prediction market on Solana devnet, resolved automatically
//! by the Pyth SOL/USD oracle. No human resolver.
//!
//! Program ID (devnet, generated for this project; the deploy keypair is
//! `program/keypair.json`, devnet only):
//! 13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv
//!
//! Eleven instructions: CreateMarket, PlaceBet, Resolve, CancelStale,
//! Claim, CashOut, FundPool, PlaceMultiBet, ClaimMulti, CashOutMulti,
//! WithdrawPool.
//! Full spec, account layouts, seeds and deploy steps: SPEC.md and README.md.

#![allow(unexpected_cfgs)]

pub mod errors;
pub mod instructions;
pub mod oracle;
pub mod state;

use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, pubkey::Pubkey,
};

solana_program::declare_id!("13NXgDuZUdnjrRcmbDhQUhcoa6fGBcjr8dKh7HfvCpjv");

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    instructions::process_instruction(program_id, accounts, instruction_data)
}
