use crate::{
    autoremove::AutoremoveService, local_installer::LocalInstallerService,
    packages::PackageService, repositories::RepositoryService, residues::ResidueService,
    uninstaller::UninstallerService,
};
use std::sync::Arc;

pub struct AppServices {
    pub packages: Arc<PackageService>,
    pub repositories: Arc<RepositoryService>,
    pub residues: Arc<ResidueService>,
    pub autoremove: Arc<AutoremoveService>,
    pub uninstaller: Arc<UninstallerService>,
    pub local: Arc<LocalInstallerService>,
}

impl Default for AppServices {
    fn default() -> Self {
        let packages = Arc::new(PackageService::default());
        let repositories = Arc::new(RepositoryService::new(Default::default()));
        let residues = Arc::new(ResidueService::default());
        let autoremove = Arc::new(AutoremoveService::new(
            Arc::clone(&packages),
            Arc::clone(&residues),
        ));
        let uninstaller = Arc::new(UninstallerService::new(
            Arc::clone(&packages),
            Arc::clone(&repositories),
            Arc::clone(&residues),
            Arc::clone(&autoremove),
        ));
        let local = Arc::new(LocalInstallerService::default());
        Self {
            packages,
            repositories,
            residues,
            autoremove,
            uninstaller,
            local,
        }
    }
}

impl AppServices {
    pub fn any_operation_in_progress(&self) -> bool {
        self.uninstaller.is_in_progress()
            || self.autoremove.is_in_progress()
            || self.local.is_in_progress()
    }
}
