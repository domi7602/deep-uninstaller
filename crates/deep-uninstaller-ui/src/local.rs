use crate::uninstall_dialog::show_error;
use deep_uninstaller_core::{
    Result, local_installer::LocalProgressEmitter, models::*, services::AppServices,
    system::format_bytes,
};
use gtk::prelude::*;
use gtk::{
    ApplicationWindow, Box, Button, ButtonsType, CheckButton, Dialog, Label, MessageDialog,
    MessageType, Orientation, ProgressBar, ResponseType, ScrolledWindow,
};
use std::{
    cell::Cell,
    path::PathBuf,
    rc::Rc,
    sync::{Arc, mpsc},
};

enum LocalInstallEvent {
    Preview(Result<LocalInstallPreview>),
    Progress(LocalInstallProgress),
    Finished(Result<LocalInstallResult>),
}

pub fn choose_and_open_local_install(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let chooser = gtk::FileChooserDialog::new(
        Some("Portables Archiv auswählen"),
        Some(parent),
        gtk::FileChooserAction::Open,
    );
    chooser.set_modal(true);
    chooser.add_button("Abbrechen", ResponseType::Cancel);
    chooser.add_button("Auswählen", ResponseType::Accept);
    let parent = parent.clone();
    chooser.connect_response(move |chooser, response| {
        if response == ResponseType::Accept
            && let Some(path) = chooser.file().and_then(|file| file.path())
        {
            open_local_install(
                &parent,
                Arc::clone(&services),
                path,
                Rc::clone(&on_complete),
            );
        }
        chooser.close();
    });
    chooser.present();
}

pub fn open_local_install(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    archive_path: PathBuf,
    on_complete: Rc<dyn Fn()>,
) {
    let window = Dialog::new();
    window.set_title("Portable App installieren");
    window.set_transient_for(Some(parent));
    window.set_modal(true);
    window.set_default_size(720, 560);
    let content = Box::new(Orientation::Vertical, 12);
    content.set_margin_top(16);
    content.set_margin_bottom(16);
    content.set_margin_start(16);
    content.set_margin_end(16);
    let title = Label::new(Some(&archive_path.display().to_string()));
    title.set_xalign(0.0);
    title.set_line_wrap(true);
    content.pack_start(&title, false, false, 0);
    let summary = Label::new(Some("Archiv wird sicher geprüft …"));
    summary.set_xalign(0.0);
    summary.set_line_wrap(true);
    summary.set_selectable(true);
    content.pack_start(&summary, false, false, 0);
    let warnings = Label::new(None);
    warnings.set_xalign(0.0);
    warnings.set_line_wrap(true);
    warnings.set_selectable(true);
    content.pack_start(&warnings, false, false, 0);
    let confirm =
        CheckButton::with_label("Archiv und Zielpfad geprüft; portable App installieren.");
    confirm.set_sensitive(false);
    content.pack_start(&confirm, false, false, 0);
    let status = Label::new(Some("Vorschau wird erstellt …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let progress = ProgressBar::new();
    content.pack_start(&progress, false, false, 0);
    let log_scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    log_scroll.set_vexpand(true);
    log_scroll.set_min_content_height(120);
    let log = gtk::TextView::new();
    log.set_editable(false);
    log.set_monospace(true);
    log_scroll.set_child(Some(&log));
    content.pack_start(&log_scroll, true, true, 0);
    window.content_area().pack_start(&content, true, true, 0);
    window.add_button("Schließen", ResponseType::Close);
    let execute = window
        .add_button("Installieren", ResponseType::Accept)
        .downcast::<Button>()
        .unwrap();
    execute.set_sensitive(false);
    execute.style_context().add_class("destructive-action");

    let preview = Rc::new(std::cell::RefCell::new(None::<LocalInstallPreview>));
    let running = Rc::new(Cell::new(false));
    let (sender, receiver) = mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    let load_path = archive_path.clone();
    tokio::spawn(async move {
        let result = load_services.local.preview(&load_path).await;
        let _ = load_sender.send(LocalInstallEvent::Preview(result));
    });

    let confirm_preview = Rc::clone(&preview);
    let confirm_clone = confirm.clone();
    let execute_confirm = execute.clone();
    confirm.connect_toggled(move |_| {
        let ready = confirm_preview
            .borrow()
            .as_ref()
            .is_some_and(|preview| !preview.blocked);
        execute_confirm.set_sensitive(confirm_clone.is_active() && ready);
    });

    let execute_services = Arc::clone(&services);
    let execute_preview = Rc::clone(&preview);
    let execute_sender = sender.clone();
    let execute_status = status.clone();
    let execute_running = Rc::clone(&running);
    let execute_button = execute.clone();
    let execute_confirm = confirm.clone();
    let execute_progress = progress.clone();
    let execute_log = log.clone();
    execute.connect_clicked(move |_| {
        let Some(preview_id) = execute_preview
            .borrow()
            .as_ref()
            .map(|preview| preview.id.clone())
        else {
            return;
        };
        if !execute_confirm.is_active() || execute_running.get() {
            return;
        }
        execute_running.set(true);
        execute_button.set_sensitive(false);
        execute_confirm.set_sensitive(false);
        execute_status.set_text("Portable App wird installiert …");
        execute_progress.set_fraction(0.0);
        execute_log.buffer().unwrap().set_text("");
        let services = Arc::clone(&execute_services);
        let sender = execute_sender.clone();
        let progress_sender = sender.clone();
        let emitter: LocalProgressEmitter = Arc::new(move |event| {
            let _ = progress_sender.send(LocalInstallEvent::Progress(event));
        });
        tokio::spawn(async move {
            let result = services.local.install(&preview_id, emitter).await;
            let _ = sender.send(LocalInstallEvent::Finished(result));
        });
    });

    let summary_timer = summary.clone();
    let warnings_timer = warnings.clone();
    let confirm_timer = confirm.clone();
    let execute_timer = execute.clone();
    let preview_timer = Rc::clone(&preview);
    let status_timer = status.clone();
    let progress_timer = progress.clone();
    let running_timer = Rc::clone(&running);
    let window_timer = window.clone();
    let on_complete_timer = Rc::clone(&on_complete);

    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
                LocalInstallEvent::Preview(result) => match result {
                    Ok(result) => {
                        summary_timer.set_text(&format!(
                            "{}
Ziel: {}
Startpunkt: {}
{} Datei(en) · {} · SHA-256 {}
Archiv: {}",
                            result.name,
                            result.target_dir.display(),
                            result.entrypoint_relative.display(),
                            result.file_count,
                            format_bytes(result.total_bytes),
                            result.sha256,
                            result.archive_name
                        ));
                        warnings_timer.set_text(&result.warnings.join(
                            "
",
                        ));
                        confirm_timer.set_sensitive(!result.blocked);
                        execute_timer.set_sensitive(false);
                        if result.blocked {
                            status_timer
                                .set_text(result.block_reason.as_deref().unwrap_or("Blockiert."));
                        } else {
                            status_timer.set_text("Vorschau bereit.");
                        }
                        *preview_timer.borrow_mut() = Some(result);
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&window_timer, &error.to_string());
                    }
                },
                LocalInstallEvent::Progress(progress_event) => {
                    if let Some(value) = progress_event.progress {
                        progress_timer.set_fraction(value as f64 / 100.0);
                        progress_timer.set_text(Some(&format!("{value} %")));
                    }
                    status_timer.set_text(&progress_event.message);
                }
                LocalInstallEvent::Finished(result) => match result {
                    Ok(result) => {
                        status_timer.set_text(&result.message);
                        on_complete_timer();
                        window_timer.response(ResponseType::Close);
                    }
                    Err(error) => {
                        running_timer.set(false);
                        execute_timer.set_sensitive(true);
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&window_timer, &error.to_string());
                    }
                },
            }
        }
        glib::ControlFlow::Continue
    });

    let running_close = Rc::clone(&running);
    window.connect_delete_event(move |_, _| {
        if running_close.get() {
            gtk::glib::Propagation::Stop
        } else {
            gtk::glib::Propagation::Proceed
        }
    });
    window.connect_response(move |window, response| {
        if response == ResponseType::Close && !running.get() {
            window.close();
        }
    });
    window.present();
}

enum LocalAppsEvent {
    Load(Result<LocalAppListResult>),
    Removed(Result<LocalAppRemovalResult>),
    Folder(Result<PathBuf>),
}

pub fn open_local_apps(
    parent: &ApplicationWindow,
    services: Arc<AppServices>,
    on_complete: Rc<dyn Fn()>,
) {
    let window = Dialog::new();
    window.set_title("Portable Installationen");
    window.set_transient_for(Some(parent));
    window.set_modal(true);
    window.set_default_size(760, 560);
    let content = Box::new(Orientation::Vertical, 12);
    content.set_margin_top(14);
    content.set_margin_bottom(14);
    content.set_margin_start(14);
    content.set_margin_end(14);
    let status = Label::new(Some("Lokale Apps werden gelesen …"));
    status.set_xalign(0.0);
    status.set_line_wrap(true);
    content.pack_start(&status, false, false, 0);
    let list = Box::new(Orientation::Vertical, 8);
    let scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    scroll.set_vexpand(true);
    scroll.set_child(Some(&list));
    content.pack_start(&scroll, true, true, 0);
    window.content_area().pack_start(&content, true, true, 0);
    window.add_button("Schließen", ResponseType::Close);
    let (sender, receiver) = mpsc::channel();
    let load_services = Arc::clone(&services);
    let load_sender = sender.clone();
    tokio::spawn(async move {
        let result = load_services.local.list().await;
        let _ = load_sender.send(LocalAppsEvent::Load(result));
    });
    let status_timer = status.clone();
    let list_timer = list.clone();
    let window_timer = window.clone();
    let services_timer = Arc::clone(&services);
    let on_complete_timer = Rc::clone(&on_complete);
    glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
        while let Ok(event) = receiver.try_recv() {
            match event {
                LocalAppsEvent::Load(result) => match result {
                    Ok(result) => {
                        status_timer.set_text(&format!("{} lokale App(s)", result.apps.len()));
                        clear(&list_timer);
                        for app in &result.apps {
                            add_local_app(
                                &list_timer,
                                app,
                                Arc::clone(&services_timer),
                                sender.clone(),
                            );
                        }
                        list_timer.show_all();
                    }
                    Err(error) => {
                        status_timer.set_text(&format!("Fehler: {error}"));
                        show_error(&window_timer, &error.to_string());
                    }
                },
                LocalAppsEvent::Removed(result) => match result {
                    Ok(result) => {
                        status_timer.set_text(&format!(
                            "{} entfernt · {} freigegeben",
                            result.name,
                            format_bytes(result.freed_bytes)
                        ));
                        on_complete_timer();
                    }
                    Err(error) => show_error(&window_timer, &error.to_string()),
                },
                LocalAppsEvent::Folder(result) => match result {
                    Ok(path) => {
                        if let Err(error) = std::process::Command::new("xdg-open").arg(path).spawn()
                        {
                            show_error(&window_timer, &error.to_string());
                        }
                    }
                    Err(error) => show_error(&window_timer, &error.to_string()),
                },
            }
        }
        glib::ControlFlow::Continue
    });
    window.connect_response(|window, response| {
        if response == ResponseType::Close {
            window.close();
        }
    });
    window.present();
}

fn add_local_app(
    list: &Box,
    app: &LocalApp,
    services: Arc<AppServices>,
    sender: mpsc::Sender<LocalAppsEvent>,
) {
    let row = Box::new(Orientation::Horizontal, 8);
    let copy = Box::new(Orientation::Vertical, 4);
    let label = Label::new(Some(&format!(
        "{}\n{}\n{} · {} · {} Datei(en)",
        app.name,
        app.source_archive,
        app.target_dir.display(),
        format_bytes(app.total_bytes),
        app.file_count
    )));
    label.set_xalign(0.0);
    label.set_line_wrap(true);
    copy.pack_start(&label, true, true, 0);
    let open_button = Button::with_label("Ordner öffnen");
    let remove_button = Button::with_label("Entfernen");
    remove_button
        .style_context()
        .add_class("destructive-action");
    row.pack_start(&copy, true, true, 0);
    row.pack_end(&remove_button, false, false, 0);
    row.pack_end(&open_button, false, false, 0);
    list.pack_start(&row, false, false, 0);
    let open_services = Arc::clone(&services);
    let open_sender = sender.clone();
    let id = app.id.clone();
    open_button.connect_clicked(move |_| {
        let services = Arc::clone(&open_services);
        let sender = open_sender.clone();
        let id = id.clone();
        tokio::spawn(async move {
            let result = services.local.resolve_folder(&id).await;
            let _ = sender.send(LocalAppsEvent::Folder(result));
        });
    });
    let remove_services = Arc::clone(&services);
    let remove_sender = sender.clone();
    let id = app.id.clone();
    let name = app.name.clone();
    remove_button.connect_clicked(move |button| {
        let parent = button
            .toplevel()
            .and_then(|widget| widget.downcast::<gtk::Window>().ok());
        let confirm = MessageDialog::new(
            parent.as_ref(),
            gtk::DialogFlags::MODAL,
            MessageType::Question,
            ButtonsType::YesNo,
            &format!("{} wirklich entfernen?", name),
        );
        let response = confirm.run();
        confirm.close();
        if response != ResponseType::Yes {
            return;
        }
        let services = Arc::clone(&remove_services);
        let sender = remove_sender.clone();
        let id = id.clone();
        tokio::spawn(async move {
            let result = services.local.remove(&id).await;
            let _ = sender.send(LocalAppsEvent::Removed(result));
        });
    });
}

fn clear(container: &Box) {
    for child in container.children() {
        container.remove(&child);
    }
}
