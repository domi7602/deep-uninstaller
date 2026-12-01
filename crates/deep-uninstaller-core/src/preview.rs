use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::Serialize;
use sha2::Sha256;
use std::sync::OnceLock;

type HmacSha256 = Hmac<Sha256>;

fn signing_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut key = [0_u8; 32];
        rand::rng().fill_bytes(&mut key);
        key
    })
}

pub fn create_removal_preview_id<T: Serialize>(operation: &str, plan: &T) -> String {
    let payload = serde_json::to_vec(&(operation, plan))
        .expect("Deinstallationsplan muss serialisierbar sein");
    let mut mac =
        HmacSha256::new_from_slice(signing_key()).expect("HMAC-Schlüssel muss gültig sein");
    mac.update(&payload);
    hex::encode(mac.finalize().into_bytes())
}

pub fn is_removal_preview_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}
