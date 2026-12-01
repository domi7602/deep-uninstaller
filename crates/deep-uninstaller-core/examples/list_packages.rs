use deep_uninstaller_core::{packages::PackageService, system::format_bytes};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let service = PackageService::default();
    let result = service.list(true).await?;
    println!("Quellen: {:?}", result.available_sources);
    println!("Pakete: {}", result.packages.len());
    for package in result.packages.iter().take(20) {
        println!(
            "{:<28} {:<10} {:<12} {}{}",
            package.display_name,
            package.source,
            format_bytes(package.size_bytes),
            package.name,
            if package.is_protected {
                " [geschützt]"
            } else {
                ""
            }
        );
    }
    Ok(())
}
