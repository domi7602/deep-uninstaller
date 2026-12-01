pub mod autoremove;
pub mod command;
pub mod desktop_metadata;
pub mod error;
pub mod leftovers;
pub mod local_installer;
pub mod models;
pub mod packages;
pub mod preview;
pub mod protection;
pub mod repositories;
pub mod residues;
pub mod services;
pub mod system;
pub mod uninstaller;

pub use error::{Error, Result};
