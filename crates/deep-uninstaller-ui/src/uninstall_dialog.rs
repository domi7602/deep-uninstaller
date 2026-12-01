use deep_uninstaller_core::{
    Result, models::*, services::AppServices, system::format_bytes, uninstaller::ProgressEmitter,
};
use gtk::prelude::*;
use gtk::{
    Box, Button, ButtonsType, CheckButton, Dialog, DialogFlags, Label, MessageDialog, MessageType,
    Orientation, ProgressBar, ResponseType, ScrolledWindow, TextView,
};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::{Arc, mpsc},
};

enum DialogEvent {
    Preview(Result<UninstallPreview>),
    Progress(UninstallProgress),
    Finished(UninstallExecuteResult),
}

pub struct UninstallDialog {
    pub window: Dialog,
    services: Arc<AppServices>,
    packages: Vec<InstalledPackage>,
    preview: Rc<RefCell<Option<UninstallPreview>>>,
    selected_leftovers: Rc<RefCell<std::collections::HashSet<String>>>,
    selected_repositories: Rc<RefCell<std::collections::HashSet<String>>>,
    leftovers_box: Box,
    repositories_box: Box,
    warnings_label: Label,
    summary_label: Label,
    status_label: Label,
    progress_bar: ProgressBar,
    log_view: TextView,
    clean_cache: CheckButton,
    confirm: CheckButton,
    execute_button: Button,
    close_button: Button,
    running: Rc<Cell<bool>>,
    on_complete: Rc<dyn Fn()>,
}

impl UninstallDialog {
    pub fn new(
        parent: &gtk::ApplicationWindow,
        services: Arc<AppServices>,
        packages: Vec<InstalledPackage>,
        on_complete: Rc<dyn Fn()>,
    ) -> Rc<Self> {
        let window = Dialog::new();
        window.set_title("Tief deinstallieren");
        window.set_transient_for(Some(parent));
        window.set_modal(true);
        window.set_default_size(820, 700);

        let content = Box::new(Orientation::Vertical, 14);
        content.set_margin_top(18);
        content.set_margin_bottom(18);
        content.set_margin_start(18);
        content.set_margin_end(18);

        let summary_label = Label::new(None);
        summary_label.set_xalign(0.0);
        summary_label.set_line_wrap(true);
        content.pack_start(&summary_label, false, false, 0);

        let warnings_label = Label::new(None);
        warnings_label.set_xalign(0.0);
        warnings_label.set_line_wrap(true);
        warnings_label.set_selectable(true);
        content.pack_start(&warnings_label, false, false, 0);

        let leftovers_title = Label::new(Some("Benutzerdaten"));
        leftovers_title.set_xalign(0.0);
        leftovers_title.style_context().add_class("heading");
        content.pack_start(&leftovers_title, false, false, 0);
        let leftovers_box = Box::new(Orientation::Vertical, 6);
        content.pack_start(&leftovers_box, false, false, 0);

        let repositories_title = Label::new(Some("Drittanbieter-Paketquellen"));
        repositories_title.set_xalign(0.0);
        repositories_title.style_context().add_class("heading");
        content.pack_start(&repositories_title, false, false, 0);
        let repositories_box = Box::new(Orientation::Vertical, 6);
        content.pack_start(&repositories_box, false, false, 0);

        let clean_cache = CheckButton::with_label("APT-Download-Cache ebenfalls leeren");
        content.pack_start(&clean_cache, false, false, 0);

        let confirm = CheckButton::with_label(
            "Ich habe die Vorschau geprüft und möchte die Deinstallation starten.",
        );
        content.pack_start(&confirm, false, false, 0);

        let status_label = Label::new(Some("Deinstallationsplan wird erstellt …"));
        status_label.set_xalign(0.0);
        status_label.set_line_wrap(true);
        content.pack_start(&status_label, false, false, 0);

        let progress_bar = ProgressBar::new();
        content.pack_start(&progress_bar, false, false, 0);

        let log_scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
        log_scroll.set_vexpand(true);
        log_scroll.set_min_content_height(150);
        let log_view = TextView::new();
        log_view.set_editable(false);
        log_view.set_monospace(true);
        log_scroll.set_child(Some(&log_view));
        content.pack_start(&log_scroll, true, true, 0);

        window.content_area().pack_start(&content, true, true, 0);
        let close_button = window
            .add_button("Schließen", ResponseType::Close)
            .downcast::<Button>()
            .unwrap();
        let execute_button = window
            .add_button("Deinstallieren", ResponseType::Accept)
            .downcast::<Button>()
            .unwrap();
        execute_button.set_sensitive(false);
        confirm.set_sensitive(false);
        execute_button
            .style_context()
            .add_class("destructive-action");

        let dialog = Rc::new(Self {
            window,
            services,
            packages,
            preview: Rc::new(RefCell::new(None)),
            selected_leftovers: Rc::new(RefCell::new(std::collections::HashSet::new())),
            selected_repositories: Rc::new(RefCell::new(std::collections::HashSet::new())),
            leftovers_box,
            repositories_box,
            warnings_label,
            summary_label,
            status_label,
            progress_bar,
            log_view,
            clean_cache,
            confirm,
            execute_button,
            close_button,
            running: Rc::new(Cell::new(false)),
            on_complete,
        });
        dialog.connect_signals();
        dialog.start_preview();
        dialog.window.present();
        dialog
    }

    fn connect_signals(self: &Rc<Self>) {
        let running = Rc::clone(&self.running);
        let window = self.window.clone();
        self.window.connect_response(move |_, response| {
            if response == ResponseType::Close && !running.get() {
                window.close();
            }
        });

        let running = Rc::clone(&self.running);
        self.window.connect_delete_event(move |_, _| {
            if running.get() {
                gtk::glib::Propagation::Stop
            } else {
                gtk::glib::Propagation::Proceed
            }
        });

        let weak = Rc::downgrade(self);
        self.execute_button.connect_clicked(move |_| {
            if let Some(dialog) = weak.upgrade() {
                dialog.start_execute();
            }
        });

        let preview = Rc::clone(&self.preview);
        let execute_button = self.execute_button.clone();
        self.confirm.connect_toggled(move |confirm| {
            let ready = preview
                .borrow()
                .as_ref()
                .is_some_and(|preview| !preview.blocked);
            execute_button.set_sensitive(confirm.is_active() && ready);
        });
    }

    fn start_preview(self: &Rc<Self>) {
        let ids = self
            .packages
            .iter()
            .map(|package| package.id.clone())
            .collect::<Vec<_>>();
        let services = Arc::clone(&self.services);
        let (sender, receiver) = mpsc::channel();
        tokio::spawn(async move {
            let result = services.uninstaller.preview_uninstall(&ids, false).await;
            let _ = sender.send(DialogEvent::Preview(result));
        });

        let preview = Rc::clone(&self.preview);
        let selected_leftovers = Rc::clone(&self.selected_leftovers);
        let selected_repositories = Rc::clone(&self.selected_repositories);
        let leftovers_box = self.leftovers_box.clone();
        let repositories_box = self.repositories_box.clone();
        let warnings_label = self.warnings_label.clone();
        let summary_label = self.summary_label.clone();
        let status_label = self.status_label.clone();
        let execute_button = self.execute_button.clone();
        let confirm = self.confirm.clone();
        let window = self.window.clone();

        glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
            while let Ok(event) = receiver.try_recv() {
                if let DialogEvent::Preview(result) = event {
                    match result {
                        Ok(result) => {
                            let count = result.targets.len();
                            let size = result
                                .targets
                                .iter()
                                .map(|package| package.size_bytes)
                                .sum::<u64>();
                            summary_label.set_text(&format!(
                                "{count} Paket(e) · {}\n{}",
                                format_bytes(size),
                                result
                                    .targets
                                    .iter()
                                    .map(|package| package.name.as_str())
                                    .collect::<Vec<_>>()
                                    .join(" · ")
                            ));
                            warnings_label.set_text(&result.warnings.join(
                                "

                ",
                            ));
                            selected_leftovers.borrow_mut().clear();
                            selected_repositories.borrow_mut().clear();
                            clear_box(&leftovers_box);
                            clear_box(&repositories_box);
                            for leftover in &result.leftovers {
                                let check = CheckButton::with_label(&format!(
                                    "{} · {} · {}",
                                    leftover.label,
                                    format_bytes(leftover.size_bytes),
                                    leftover.path.display()
                                ));
                                let selected = Rc::clone(&selected_leftovers);
                                let id = leftover.id.clone();
                                check.connect_toggled(move |check| {
                                    if check.is_active() {
                                        selected.borrow_mut().insert(id.clone());
                                    } else {
                                        selected.borrow_mut().remove(&id);
                                    }
                                });
                                leftovers_box.pack_start(&check, false, false, 0);
                            }
                            for repository in &result.repositories {
                                let check = CheckButton::with_label(&format!(
                                    "{} · {}",
                                    repository.label,
                                    repository.file.display()
                                ));
                                check.set_sensitive(repository.removable);
                                let selected = Rc::clone(&selected_repositories);
                                let id = repository.id.clone();
                                check.connect_toggled(move |check| {
                                    if check.is_active() {
                                        selected.borrow_mut().insert(id.clone());
                                    } else {
                                        selected.borrow_mut().remove(&id);
                                    }
                                });
                                repositories_box.pack_start(&check, false, false, 0);
                            }
                            leftovers_box.show_all();
                            repositories_box.show_all();
                            status_label.set_text(if result.blocked {
                                "Deinstallation sicherheitsbedingt gesperrt."
                            } else {
                                "Vorschau bereit. Bitte prüfen und bestätigen."
                            });
                            execute_button.set_sensitive(!result.blocked && confirm.is_active());
                            confirm.set_sensitive(!result.blocked);
                            *preview.borrow_mut() = Some(result);
                        }
                        Err(error) => {
                            status_label.set_text(&format!("Vorschau fehlgeschlagen: {error}"));
                            show_error(&window, &error.to_string());
                        }
                    }
                    return glib::ControlFlow::Break;
                }
            }
            glib::ControlFlow::Continue
        });
    }

    fn start_execute(self: &Rc<Self>) {
        let Some(preview) = self.preview.borrow().clone() else {
            return;
        };
        if preview.blocked || !self.confirm.is_active() || self.running.get() {
            return;
        }
        self.running.set(true);
        self.execute_button.set_sensitive(false);
        self.close_button.set_sensitive(false);
        self.confirm.set_sensitive(false);
        self.clean_cache.set_sensitive(false);
        self.progress_bar.set_fraction(0.0);
        self.progress_bar.set_text(Some("0 %"));
        self.log_view.buffer().unwrap().set_text("");
        self.status_label
            .set_text("Deinstallation wird vorbereitet …");

        let request = UninstallRequest {
            preview_id: preview.preview_id,
            package_ids: preview.package_ids,
            leftover_ids: self.selected_leftovers.borrow().iter().cloned().collect(),
            repository_ids: self
                .selected_repositories
                .borrow()
                .iter()
                .cloned()
                .collect(),
            clean_cache: self.clean_cache.is_active(),
        };
        let services = Arc::clone(&self.services);
        let (sender, receiver) = mpsc::channel();
        let progress_sender = sender.clone();
        let emitter: ProgressEmitter = Arc::new(move |progress| {
            let _ = progress_sender.send(DialogEvent::Progress(progress));
        });
        tokio::spawn(async move {
            let result = services
                .uninstaller
                .execute_uninstall(request, emitter)
                .await;
            let _ = sender.send(DialogEvent::Finished(result));
        });

        let running = Rc::clone(&self.running);
        let execute_button = self.execute_button.clone();
        let close_button = self.close_button.clone();
        let confirm = self.confirm.clone();
        let clean_cache = self.clean_cache.clone();
        let progress_bar = self.progress_bar.clone();
        let log_view = self.log_view.clone();
        let status_label = self.status_label.clone();
        let window = self.window.clone();
        let on_complete = Rc::clone(&self.on_complete);
        let preview_state = Rc::clone(&self.preview);
        let selected_leftovers = Rc::clone(&self.selected_leftovers);
        let selected_repositories = Rc::clone(&self.selected_repositories);
        let leftovers_box = self.leftovers_box.clone();
        let repositories_box = self.repositories_box.clone();
        let warnings_label = self.warnings_label.clone();
        let summary_label = self.summary_label.clone();

        glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
            while let Ok(event) = receiver.try_recv() {
                match event {
                    DialogEvent::Progress(progress) => {
                        if let Some(value) = progress.progress {
                            progress_bar.set_fraction(value as f64 / 100.0);
                            progress_bar.set_text(Some(&format!("{value} %")));
                        }
                        status_label.set_text(&progress.message);
                        let buffer = log_view.buffer().unwrap();
                        let existing = buffer
                            .text(&buffer.start_iter(), &buffer.end_iter(), false)
                            .map(|value| value.to_string())
                            .unwrap_or_default();
                        let joined = progress.log.join(
                            "
",
                        );
                        if !joined.is_empty() {
                            buffer.set_text(&joined);
                        } else if !existing.is_empty() {
                            buffer.set_text(&existing);
                        }
                    }
                    DialogEvent::Finished(result) => {
                        running.set(false);
                        close_button.set_sensitive(true);
                        match result {
                            UninstallExecuteResult::Success { .. } => {
                                status_label.set_text("Deinstallation abgeschlossen.");
                                on_complete();
                                window.response(ResponseType::Close);
                                return glib::ControlFlow::Break;
                            }
                            UninstallExecuteResult::Failure {
                                message,
                                updated_preview,
                            } => {
                                status_label.set_text(&message);
                                if let Some(updated) = updated_preview {
                                    warnings_label.set_text(&updated.warnings.join(
                                        "

",
                                    ));
                                    summary_label.set_text(
                                        &updated
                                            .targets
                                            .iter()
                                            .map(|package| package.name.as_str())
                                            .collect::<Vec<_>>()
                                            .join(" · "),
                                    );
                                    selected_leftovers.borrow_mut().clear();
                                    selected_repositories.borrow_mut().clear();
                                    clear_box(&leftovers_box);
                                    clear_box(&repositories_box);
                                    for leftover in &updated.leftovers {
                                        let check = CheckButton::with_label(&format!(
                                            "{} · {} · {}",
                                            leftover.label,
                                            format_bytes(leftover.size_bytes),
                                            leftover.path.display()
                                        ));
                                        let selected = Rc::clone(&selected_leftovers);
                                        let id = leftover.id.clone();
                                        check.connect_toggled(move |check| {
                                            if check.is_active() {
                                                selected.borrow_mut().insert(id.clone());
                                            } else {
                                                selected.borrow_mut().remove(&id);
                                            }
                                        });
                                        leftovers_box.pack_start(&check, false, false, 0);
                                    }
                                    for repository in &updated.repositories {
                                        let check = CheckButton::with_label(&format!(
                                            "{} · {}",
                                            repository.label,
                                            repository.file.display()
                                        ));
                                        check.set_sensitive(repository.removable);
                                        let selected = Rc::clone(&selected_repositories);
                                        let id = repository.id.clone();
                                        check.connect_toggled(move |check| {
                                            if check.is_active() {
                                                selected.borrow_mut().insert(id.clone());
                                            } else {
                                                selected.borrow_mut().remove(&id);
                                            }
                                        });
                                        repositories_box.pack_start(&check, false, false, 0);
                                    }
                                    leftovers_box.show_all();
                                    repositories_box.show_all();
                                    execute_button.set_sensitive(false);
                                    confirm.set_sensitive(!updated.blocked);
                                    confirm.set_active(false);
                                    clean_cache.set_active(false);
                                    clean_cache.set_sensitive(true);
                                    *preview_state.borrow_mut() = Some(updated);
                                } else {
                                    show_error(&window, &message);
                                }
                                return glib::ControlFlow::Break;
                            }
                        }
                    }
                    DialogEvent::Preview(_) => {}
                }
            }
            glib::ControlFlow::Continue
        });
    }
}

fn clear_box(container: &Box) {
    for child in container.children() {
        container.remove(&child);
    }
}

pub fn show_error(parent: &impl IsA<gtk::Window>, message: &str) {
    let dialog = MessageDialog::new(
        Some(parent),
        DialogFlags::MODAL,
        MessageType::Error,
        ButtonsType::Close,
        message,
    );
    dialog.run();
    dialog.close();
}
