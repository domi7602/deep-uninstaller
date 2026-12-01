use crate::uninstall_dialog::show_error;
use deep_uninstaller_core::{
    Result,
    models::*,
    packages::{execute_apt_clean, get_apt_cache_info},
    services::AppServices,
    system::format_bytes,
};
use gtk::prelude::*;
use gtk::{
    ApplicationWindow, Box, Button, CheckButton, Dialog, Label, Orientation, ResponseType,
    ScrolledWindow,
};
use std::{cell::RefCell, collections::HashSet, rc::Rc, sync::Arc};

enum RepositoryEvent {
    Load(Result<RepositoryScanResult>),
    Removed(Result<RepositoryRemovalResult>),
}

pub fn open_repositories(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let dialog = Dialog::new();
    dialog.set_title("Drittanbieter-Paketquellen");
    dialog.set_transient_for(Some(parent));
    dialog.set_modal(true);
    dialog.set_default_size(760, 620);

    let content = Box::new(Orientation::Vertical, 12);
    margins(&content);
    let status = Label::new(Some("Paketquellen werden geprüft …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let list = Box::new(Orientation::Vertical, 8);
    let scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    scroll.set_vexpand(true);
    scroll.set_child(Some(&list));
    content.pack_start(&scroll, true, true, 0);
    let warning = Label::new(Some(
        "Nur ausgewählte Dateien in /etc/apt/sources.list.d werden mit Administratorrechten entfernt. Installierte Programme und geteilte Schlüssel bleiben erhalten.",
    ));
    warning.set_line_wrap(true);
    warning.set_xalign(0.0);
    content.pack_start(&warning, false, false, 0);
    let confirm = CheckButton::with_label(
        "Auswahl geprüft; Quelldateien und nicht geteilte Schlüssel entfernen.",
    );
    content.pack_start(&confirm, false, false, 0);
    dialog.content_area().pack_start(&content, true, true, 0);
    dialog.add_button("Schließen", ResponseType::Close);
    let remove_button = dialog
        .add_button("Quellen entfernen", ResponseType::Accept)
        .downcast::<Button>()
        .unwrap();
    remove_button.set_sensitive(false);
    remove_button
        .style_context()
        .add_class("destructive-action");

    let selected = Rc::new(RefCell::new(HashSet::<String>::new()));
    let (sender, receiver) = std::sync::mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    tokio::spawn(async move {
        let result = load_services.repositories.scan(Default::default()).await;
        let _ = load_sender.send(RepositoryEvent::Load(result));
    });

    let confirm_clone = confirm.clone();
    let selected_for_confirm = Rc::clone(&selected);
    let remove_for_confirm = remove_button.clone();
    confirm.connect_toggled(move |_| {
        remove_for_confirm
            .set_sensitive(confirm_clone.is_active() && !selected_for_confirm.borrow().is_empty());
    });

    let remove_services = Arc::clone(&services);
    let remove_selected = Rc::clone(&selected);
    let remove_confirm = confirm.clone();
    let remove_status = status.clone();
    let remove_sender = sender.clone();

    remove_button.connect_clicked(move |_| {
        let ids = remove_selected.borrow().iter().cloned().collect::<Vec<_>>();
        if ids.is_empty() || !remove_confirm.is_active() {
            return;
        }
        remove_status.set_text("Administratorrechte werden angefordert …");
        let services = Arc::clone(&remove_services);
        let sender = remove_sender.clone();
        tokio::spawn(async move {
            let result = services.repositories.remove(&ids, None).await;
            let _ = sender.send(RepositoryEvent::Removed(result));
        });
    });

    let selected_for_timer = Rc::clone(&selected);
    let status_for_timer = status.clone();
    let list_for_timer = list.clone();
    let confirm_for_timer = confirm.clone();
    let remove_for_timer = remove_button.clone();
    let dialog_for_timer = dialog.clone();
    let on_complete_for_timer = Rc::clone(&on_complete);
    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
                RepositoryEvent::Load(result) => match result {
                    Ok(scan) => {
                        status_for_timer.set_text(&format!(
                            "{} Drittanbieter-Quelle(n) gefunden · {} Einträge geprüft",
                            scan.repositories.len(),
                            scan.source_count
                        ));
                        clear(&list_for_timer);
                        for repo in &scan.repositories {
                            let label = format!(
                                "{}\n{}\n{} / {}{}",
                                repo.label,
                                repo.file.display(),
                                if repo.suites.is_empty() {
                                    "—".into()
                                } else {
                                    repo.suites.join(" ")
                                },
                                repo.components.join(" "),
                                if repo.used_by.is_empty() {
                                    String::new()
                                } else {
                                    format!("\nin Benutzung: {}", repo.used_by.join(", "))
                                }
                            );
                            let check = CheckButton::with_label(&label);
                            check.set_sensitive(repo.removable);
                            let selected = Rc::clone(&selected_for_timer);
                            let id = repo.id.clone();
                            let confirm = confirm_for_timer.clone();
                            let button = remove_for_timer.clone();
                            check.connect_toggled(move |check| {
                                if check.is_active() {
                                    selected.borrow_mut().insert(id.clone());
                                } else {
                                    selected.borrow_mut().remove(&id);
                                }
                                button.set_sensitive(
                                    confirm.is_active() && !selected.borrow().is_empty(),
                                );
                            });
                            list_for_timer.pack_start(&check, false, false, 0);
                        }
                        list_for_timer.show_all();
                    }
                    Err(error) => {
                        status_for_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_for_timer, &error.to_string());
                    }
                },
                RepositoryEvent::Removed(result) => match result {
                    Ok(result) => {
                        status_for_timer.set_text(&format!(
                            "{} Quelldatei(en) und {} Schlüsseldatei(en) entfernt.",
                            result.removed_files.len(),
                            result.removed_keyrings.len()
                        ));
                        selected_for_timer.borrow_mut().clear();
                        confirm_for_timer.set_active(false);
                        remove_for_timer.set_sensitive(false);
                        on_complete_for_timer();
                    }
                    Err(error) => {
                        status_for_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_for_timer, &error.to_string());
                    }
                },
            }
        }
        glib::ControlFlow::Continue
    });

    dialog.connect_response(|dialog, response| {
        if response == ResponseType::Close {
            dialog.close();
        }
    });
    dialog.present();
}

enum ResidueEvent {
    Load(Result<ResidueScanResult>),
    Purged(Result<ResiduePurgeResult>),
}

pub fn open_residues(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let dialog = Dialog::new();
    dialog.set_title("Konfigurationsreste");
    dialog.set_transient_for(Some(parent));
    dialog.set_modal(true);
    dialog.set_default_size(760, 620);
    let content = Box::new(Orientation::Vertical, 12);
    margins(&content);
    let status = Label::new(Some("Konfigurationsreste werden gesucht …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let list = Box::new(Orientation::Vertical, 8);
    let scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    scroll.set_vexpand(true);
    scroll.set_child(Some(&list));
    content.pack_start(&scroll, true, true, 0);
    let warning = Label::new(Some(
        "Pakete im dpkg-Zustand rc: registrierte Reste werden entfernt; Daten in deinem Home-Verzeichnis bleiben unberührt.",
    ));
    warning.set_line_wrap(true);
    warning.set_xalign(0.0);
    content.pack_start(&warning, false, false, 0);
    let confirm =
        CheckButton::with_label("Auswahl geprüft; Paketreste mit Administratorrechten entfernen.");
    content.pack_start(&confirm, false, false, 0);
    dialog.content_area().pack_start(&content, true, true, 0);
    dialog.add_button("Schließen", ResponseType::Close);
    let remove_button = dialog
        .add_button("Reste entfernen", ResponseType::Accept)
        .downcast::<Button>()
        .unwrap();
    remove_button.set_sensitive(false);
    remove_button
        .style_context()
        .add_class("destructive-action");

    let selected = Rc::new(RefCell::new(HashSet::<String>::new()));
    let (sender, receiver) = std::sync::mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    tokio::spawn(async move {
        let result = load_services.residues.list(true).await;
        let _ = load_sender.send(ResidueEvent::Load(result));
    });

    let selected_confirm = Rc::clone(&selected);
    let confirm_clone = confirm.clone();
    let remove_clone = remove_button.clone();
    confirm.connect_toggled(move |_| {
        remove_clone
            .set_sensitive(confirm_clone.is_active() && !selected_confirm.borrow().is_empty())
    });

    let purge_services = Arc::clone(&services);
    let purge_selected = Rc::clone(&selected);
    let purge_sender = sender.clone();
    let purge_status = status.clone();
    remove_button.connect_clicked(move |_| {
        let ids = purge_selected.borrow().iter().cloned().collect::<Vec<_>>();
        if ids.is_empty() {
            return;
        }
        purge_status.set_text("Paketreste werden entfernt …");
        let services = Arc::clone(&purge_services);
        let sender = purge_sender.clone();
        let packages = services.packages.clone();
        tokio::spawn(async move {
            let result = services.residues.purge(&ids, &packages, None).await;
            let _ = sender.send(ResidueEvent::Purged(result));
        });
    });

    let selected_timer = Rc::clone(&selected);
    let status_timer = status.clone();
    let list_timer = list.clone();
    let confirm_timer = confirm.clone();
    let remove_timer = remove_button.clone();
    let dialog_timer = dialog.clone();
    let on_complete_timer = Rc::clone(&on_complete);
    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
                ResidueEvent::Load(result) => match result {
                    Ok(scan) => {
                        status_timer
                            .set_text(&format!("{} Paketrest(e) gefunden", scan.residues.len()));
                        clear(&list_timer);
                        for residue in &scan.residues {
                            let label = format!(
                                "{} {}
{}
{} Datei(en) · {}
{}",
                                residue.name,
                                residue.version,
                                residue.summary,
                                residue.file_count,
                                format_bytes(residue.size_bytes),
                                residue
                                    .files
                                    .iter()
                                    .take(3)
                                    .map(|path| path.display().to_string())
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            );
                            let check = CheckButton::with_label(&label);
                            let selected = Rc::clone(&selected_timer);
                            let id = residue.id.clone();
                            let confirm = confirm_timer.clone();
                            let button = remove_timer.clone();
                            check.connect_toggled(move |check| {
                                if check.is_active() {
                                    selected.borrow_mut().insert(id.clone());
                                } else {
                                    selected.borrow_mut().remove(&id);
                                }
                                button.set_sensitive(
                                    confirm.is_active() && !selected.borrow().is_empty(),
                                );
                            });
                            list_timer.pack_start(&check, false, false, 0);
                        }
                        list_timer.show_all();
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_timer, &error.to_string());
                    }
                },
                ResidueEvent::Purged(result) => match result {
                    Ok(result) => {
                        status_timer.set_text(&format!(
                            "{} Rest(e) entfernt · {} freigegeben",
                            result.removed.len(),
                            format_bytes(result.freed_bytes)
                        ));
                        selected_timer.borrow_mut().clear();
                        confirm_timer.set_active(false);
                        remove_timer.set_sensitive(false);
                        on_complete_timer();
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_timer, &error.to_string());
                    }
                },
            }
        }
        glib::ControlFlow::Continue
    });
    dialog.connect_response(|dialog, response| {
        if response == ResponseType::Close {
            dialog.close();
        }
    });
    dialog.present();
}

enum AutoremoveEvent {
    Load(Result<AutoremoveScanResult>),
    Finished(Result<AutoremoveExecuteResult>),
}

pub fn open_autoremove(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let dialog = Dialog::new();
    dialog.set_title("Verwaiste Abhängigkeiten");
    dialog.set_transient_for(Some(parent));
    dialog.set_modal(true);
    dialog.set_default_size(760, 620);
    let content = Box::new(Orientation::Vertical, 12);
    margins(&content);
    let status = Label::new(Some("APT-Simulation läuft …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let summary = Label::new(None);
    summary.set_xalign(0.0);
    content.pack_start(&summary, false, false, 0);
    let list = Box::new(Orientation::Vertical, 6);
    let scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    scroll.set_vexpand(true);
    scroll.set_child(Some(&list));
    content.pack_start(&scroll, true, true, 0);
    let confirm =
        CheckButton::with_label("Liste geprüft; apt-get -y autoremove --purge ausführen.");
    content.pack_start(&confirm, false, false, 0);
    dialog.content_area().pack_start(&content, true, true, 0);
    dialog.add_button("Schließen", ResponseType::Close);
    let remove_button = dialog
        .add_button("Abhängigkeiten entfernen", ResponseType::Accept)
        .downcast::<Button>()
        .unwrap();
    remove_button.set_sensitive(false);
    remove_button
        .style_context()
        .add_class("destructive-action");

    let scan = Rc::new(RefCell::new(None::<AutoremoveScanResult>));
    let (sender, receiver) = std::sync::mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    tokio::spawn(async move {
        let result = load_services.autoremove.list(true).await;
        let _ = load_sender.send(AutoremoveEvent::Load(result));
    });
    let confirm_scan = Rc::clone(&scan);
    let confirm_clone = confirm.clone();
    let remove_clone = remove_button.clone();
    confirm.connect_toggled(move |_| {
        let ready = confirm_scan
            .borrow()
            .as_ref()
            .is_some_and(|scan| !scan.blocked && !scan.packages.is_empty());
        remove_clone.set_sensitive(confirm_clone.is_active() && ready);
    });
    let execute_services = Arc::clone(&services);
    let execute_scan = Rc::clone(&scan);
    let execute_sender = sender.clone();
    let execute_status = status.clone();
    remove_button.connect_clicked(move |_| {
        let Some(preview_id) = execute_scan
            .borrow()
            .as_ref()
            .map(|scan| scan.preview_id.clone())
        else {
            return;
        };
        execute_status.set_text("Administratorrechte werden angefordert …");
        let services = Arc::clone(&execute_services);
        let sender = execute_sender.clone();
        tokio::spawn(async move {
            let result = services.autoremove.execute(&preview_id, None).await;
            let _ = sender.send(AutoremoveEvent::Finished(result));
        });
    });

    let scan_timer = Rc::clone(&scan);
    let status_timer = status.clone();
    let summary_timer = summary.clone();
    let list_timer = list.clone();
    let confirm_timer = confirm.clone();
    let remove_timer = remove_button.clone();
    let dialog_timer = dialog.clone();
    let on_complete_timer = Rc::clone(&on_complete);
    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
                AutoremoveEvent::Load(result) => match result {
                    Ok(result) => {
                        populate_autoremove(&list_timer, &summary_timer, &result);
                        status_timer.set_text(if result.blocked {
                            "Bereinigung sicherheitsbedingt gesperrt."
                        } else {
                            "Vorschau bereit."
                        });
                        confirm_timer.set_active(false);
                        let ready = !result.blocked && !result.packages.is_empty();
                        remove_timer.set_sensitive(false);
                        *scan_timer.borrow_mut() = Some(result);
                        if !ready {
                            confirm_timer.set_sensitive(false);
                        }
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_timer, &error.to_string());
                    }
                },
                AutoremoveEvent::Finished(result) => match result {
                    Ok(AutoremoveExecuteResult::Removed(result)) => {
                        status_timer.set_text(&format!(
                            "{} Paket(e) entfernt · {} freigegeben",
                            result.removed.len(),
                            format_bytes(result.freed_bytes)
                        ));
                        on_complete_timer();
                    }
                    Ok(AutoremoveExecuteResult::UpdatedScan { updated_scan }) => {
                        populate_autoremove(&list_timer, &summary_timer, &updated_scan);
                        status_timer
                            .set_text("APT-Vorschau hat sich geändert. Bitte erneut prüfen.");
                        confirm_timer.set_active(false);
                        *scan_timer.borrow_mut() = Some(updated_scan);
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&dialog_timer, &error.to_string());
                    }
                },
            }
        }
        glib::ControlFlow::Continue
    });
    dialog.connect_response(|dialog, response| {
        if response == ResponseType::Close {
            dialog.close();
        }
    });
    dialog.present();
}

enum CleanupEvent {
    Load(Result<CleanupSummary>),
    CacheCleaned(Result<()>),
}

#[derive(Clone, Debug)]
pub struct CleanupSummary {
    pub autoremove_count: usize,
    pub autoremove_bytes: u64,
    pub residue_count: usize,
    pub repository_count: usize,
    pub apt_cache: AptCacheInfo,
}

pub fn open_cleanup(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let dialog = Dialog::new();
    dialog.set_title("System-Bereinigung");
    dialog.set_transient_for(Some(parent));
    dialog.set_modal(true);
    dialog.set_default_size(720, 520);
    let content = Box::new(Orientation::Vertical, 14);
    margins(&content);
    let status = Label::new(Some("Bereinigung wird gescannt …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let buttons = Box::new(Orientation::Vertical, 8);
    content.pack_start(&buttons, false, false, 0);
    let autoremove_button = Button::with_label("Verwaiste Abhängigkeiten prüfen");
    buttons.pack_start(&autoremove_button, false, false, 0);
    let residues_button = Button::with_label("Konfigurationsreste verwalten");
    buttons.pack_start(&residues_button, false, false, 0);
    let repositories_button = Button::with_label("Paketquellen prüfen");
    buttons.pack_start(&repositories_button, false, false, 0);
    let cache_button = Button::with_label("APT-Download-Cache leeren");
    buttons.pack_start(&cache_button, false, false, 0);
    dialog.content_area().pack_start(&content, true, true, 0);
    dialog.add_button("Schließen", ResponseType::Close);

    let parent_auto = parent.clone();
    let services_auto = Arc::clone(&services);
    let on_complete_auto = Rc::clone(&on_complete);
    autoremove_button.connect_clicked(move |_| {
        open_autoremove(
            &parent_auto,
            Arc::clone(&services_auto),
            Rc::clone(&on_complete_auto),
        )
    });
    let parent_res = parent.clone();
    let services_res = Arc::clone(&services);
    let on_complete_res = Rc::clone(&on_complete);
    residues_button.connect_clicked(move |_| {
        open_residues(
            &parent_res,
            Arc::clone(&services_res),
            Rc::clone(&on_complete_res),
        )
    });
    let parent_repo = parent.clone();
    let services_repo = Arc::clone(&services);
    let on_complete_repo = Rc::clone(&on_complete);
    repositories_button.connect_clicked(move |_| {
        open_repositories(
            &parent_repo,
            Arc::clone(&services_repo),
            Rc::clone(&on_complete_repo),
        )
    });

    let (sender, receiver) = std::sync::mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    tokio::spawn(async move {
        let autoremove = load_services.autoremove.list(false).await.ok();
        let residues = load_services.residues.list(false).await.ok();
        let repositories = load_services
            .repositories
            .scan(Default::default())
            .await
            .ok();
        let cache = get_apt_cache_info().await;
        let _ = load_sender.send(CleanupEvent::Load(Ok(CleanupSummary {
            autoremove_count: autoremove
                .as_ref()
                .map(|scan| scan.packages.len())
                .unwrap_or(0),
            autoremove_bytes: autoremove
                .as_ref()
                .map(|scan| scan.total_bytes)
                .unwrap_or(0),
            residue_count: residues
                .as_ref()
                .map(|scan| scan.residues.len())
                .unwrap_or(0),
            repository_count: repositories
                .as_ref()
                .map(|scan| scan.repositories.len())
                .unwrap_or(0),
            apt_cache: cache,
        })));
    });
    let cache_services = Arc::clone(&services);
    let cache_sender = sender.clone();
    let cache_status = status.clone();

    cache_button.connect_clicked(move |_| {
        cache_status.set_text("Administratorrechte werden angefordert …");
        let sender = cache_sender.clone();
        let services = Arc::clone(&cache_services);
        tokio::spawn(async move {
            let result = execute_apt_clean(None).await;
            if result.is_ok() {
                services.packages.invalidate();
            }
            let _ = sender.send(CleanupEvent::CacheCleaned(result));
        });
    });

    let status_timer = status.clone();
    let cache_button_timer = cache_button.clone();
    let dialog_timer = dialog.clone();
    let on_complete_timer = Rc::clone(&on_complete);
    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
            CleanupEvent::Load(result) => match result { Ok(summary) => status_timer.set_text(&format!("{} verwaiste Abhängigkeit(en) · {} freigebbar · {} Rest(e) · {} Drittanbieter-Quelle(n) · APT-Cache {} ({} Datei(en))", summary.autoremove_count, format_bytes(summary.autoremove_bytes), summary.residue_count, summary.repository_count, format_bytes(summary.apt_cache.size_bytes), summary.apt_cache.file_count)), Err(error) => status_timer.set_text(&format!("Fehler: {error}")) },
            CleanupEvent::CacheCleaned(result) => match result { Ok(()) => { status_timer.set_text("APT-Download-Cache geleert."); on_complete_timer(); } Err(error) => { status_timer.set_text(&format!("Fehler: {error}")); show_error(&dialog_timer, &error.to_string()); } }
        }
            cache_button_timer.set_sensitive(true);
        }
        glib::ControlFlow::Continue
    });
    cache_button.set_sensitive(true);
    dialog.connect_response(|dialog, response| {
        if response == ResponseType::Close {
            dialog.close();
        }
    });
    dialog.present();
}

fn populate_autoremove(list: &Box, summary: &Label, scan: &AutoremoveScanResult) {
    clear(list);
    summary.set_text(&format!(
        "{} Paket(e) · {} freigebbar{}",
        scan.packages.len(),
        format_bytes(scan.total_bytes),
        scan.blocked_reason
            .as_ref()
            .map(|reason| format!(" · {reason}"))
            .unwrap_or_default()
    ));
    for package in &scan.packages {
        let label = Label::new(Some(&format!(
            "{} {}
{}
{}",
            package.name,
            package.version,
            package.summary,
            format_bytes(package.size_bytes)
        )));
        label.set_xalign(0.0);
        list.pack_start(&label, false, false, 0);
    }
    list.show_all();
}

fn clear(container: &Box) {
    for child in container.children() {
        container.remove(&child);
    }
}
fn margins(container: &Box) {
    container.set_margin_top(14);
    container.set_margin_bottom(14);
    container.set_margin_start(14);
    container.set_margin_end(14);
}
