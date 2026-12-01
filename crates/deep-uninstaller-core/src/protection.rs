use crate::{Error, Result, models::PackageSource};
use regex::Regex;
use std::sync::LazyLock;

const PROTECTED_NAMES: &[&str] = &[
    "apt",
    "apt-get",
    "aptitude",
    "dpkg",
    "pkexec",
    "sudo",
    "polkitd",
    "policykit-1",
    "systemd",
    "systemd-sysv",
    "udev",
    "dbus",
    "dbus-daemon",
    "dbus-user-session",
    "bash",
    "dash",
    "coreutils",
    "util-linux",
    "mount",
    "e2fsprogs",
    "procps",
    "kmod",
    "iproute2",
    "netbase",
    "network-manager",
    "ca-certificates",
    "gpg",
    "gnupg",
    "login",
    "passwd",
    "init",
    "initramfs-tools",
    "linux-firmware",
    "grub-common",
    "grub-pc",
    "grub-efi-amd64",
    "grub-efi-amd64-signed",
    "shim-signed",
    "xorg",
    "xserver-xorg",
    "xserver-xorg-core",
    "lightdm",
    "slick-greeter",
    "cinnamon",
    "cinnamon-session",
    "cinnamon-control-center",
    "mintupdate",
    "mintsources",
    "mintinstall",
    "linuxmint-keyring",
    "ubuntu-desktop",
    "linuxmint-desktop",
    "snapd",
    "flatpak",
    "core",
    "bare",
];

const PROTECTED_PREFIXES: &[&str] = &[
    "linux-image-",
    "linux-headers-",
    "linux-modules-",
    "linux-generic",
    "linux-virtual",
    "grub-",
    "systemd-",
    "cinnamon-",
    "xserver-xorg-",
];

const MINT_STANDARD_PACKAGES: &[&str] = &[
    "firefox",
    "thunderbird",
    "libreoffice",
    "rhythmbox",
    "pix",
    "xed",
    "xreader",
    "xviewer",
    "nemo",
    "file-roller",
    "celluloid",
    "hypnotix",
    "warpinator",
    "webapp-manager",
    "sticky",
    "gnome-calculator",
    "gnome-screenshot",
    "gnome-system-monitor",
    "gnome-disk-utility",
    "baobab",
    "mintinstall",
    "mintsources",
    "mintupdate",
    "mintwelcome",
    "mintdrivers",
    "gdebi",
];

const MINT_STANDARD_PREFIXES: &[&str] = &[
    "libreoffice-",
    "firefox-locale-",
    "thunderbird-locale-",
    "rhythmbox-",
    "pix-",
    "xed-",
    "xreader-",
    "xviewer-",
    "nemo-",
];

static APT_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$")
        .expect("APT-Paketname-Regex muss gültig sein")
});
static OTHER_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*$").expect("Paketname-Regex muss gültig sein")
});
static PROTECTED_RUNTIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(core[0-9]*|gnome-[0-9]+-[0-9]+|kde-frameworks-[0-9]+)$")
        .expect("Schutzregex muss gültig sein")
});

pub fn base_package_name(name: &str) -> &str {
    name.split(':').next().unwrap_or(name)
}

pub fn is_protected_package(
    name: &str,
    source: PackageSource,
    essential: bool,
    priority: Option<&str>,
) -> bool {
    let base = base_package_name(name);
    if source != PackageSource::Apt {
        return PROTECTED_NAMES.contains(&base) || PROTECTED_RUNTIME.is_match(base);
    }
    essential
        || priority == Some("required")
        || PROTECTED_NAMES.contains(&base)
        || PROTECTED_PREFIXES
            .iter()
            .any(|prefix| base.starts_with(prefix))
}

pub fn is_mint_standard_package(name: &str, source: PackageSource) -> bool {
    if source != PackageSource::Apt {
        return false;
    }
    let base = base_package_name(name);
    MINT_STANDARD_PACKAGES.contains(&base)
        || MINT_STANDARD_PREFIXES
            .iter()
            .any(|prefix| base.starts_with(prefix))
}

pub fn validate_package_name(source: PackageSource, name: &str) -> bool {
    if name.is_empty() || name.len() > 214 || name.starts_with('-') {
        return false;
    }
    match source {
        PackageSource::Apt => APT_NAME.is_match(name),
        PackageSource::Flatpak | PackageSource::Snap => OTHER_NAME.is_match(name),
    }
}

pub fn parse_package_id(id: &str) -> Option<(PackageSource, String)> {
    let (source, name) = id.split_once(':')?;
    let source = source.parse::<PackageSource>().ok()?;
    validate_package_name(source, name).then(|| (source, name.to_string()))
}

pub fn validate_package_ids(ids: &[String], maximum: usize) -> Result<Vec<String>> {
    if ids.is_empty() || ids.len() > maximum {
        return Err(Error::validation(format!(
            "Bitte wähle zwischen einem und {maximum} Paketen aus."
        )));
    }
    let mut unique = Vec::with_capacity(ids.len());
    for id in ids {
        if parse_package_id(id).is_none() {
            return Err(Error::validation(format!("Ungültige Paketkennung: {id}")));
        }
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    Ok(unique)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_apt_and_flatpak_ids() {
        assert!(parse_package_id("apt:firefox:amd64").is_some());
        assert!(parse_package_id("flatpak:org.example.App").is_some());
        assert!(parse_package_id("snap:core22").is_some());
        assert!(parse_package_id("apt:--bad").is_none());
        assert!(parse_package_id("unknown:firefox").is_none());
    }

    #[test]
    fn protects_core_system_packages() {
        assert!(is_protected_package("apt", PackageSource::Apt, false, None));
        assert!(is_protected_package(
            "linux-image-6.8.0",
            PackageSource::Apt,
            false,
            None
        ));
        assert!(is_protected_package(
            "bash",
            PackageSource::Apt,
            false,
            None
        ));
        assert!(!is_protected_package(
            "firefox",
            PackageSource::Apt,
            false,
            None
        ));
        assert!(is_protected_package(
            "firefox",
            PackageSource::Apt,
            true,
            None
        ));
    }
}
