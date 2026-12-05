mod cleanup;
mod local;
mod uninstall_dialog;

use deep_uninstaller_core::{
    models::*,
    services::AppServices,
    system::{format_bytes, system_info},
};
use gtk::prelude::*;
use gtk::{
    Application, ApplicationWindow, Box, Button, ButtonsType, CellRendererText, CellRendererToggle,
    ComboBoxText, DialogFlags, Label, ListStore, MessageDialog, MessageType, Orientation,
    PolicyType, ScrolledWindow, SearchEntry, TreeView, TreeViewColumn,
};
use std::{cell::RefCell, collections::HashSet, rc::Rc, sync::Arc};
use uninstall_dialog::{UninstallDialog, show_error};

const APP_ID: &str = "dev.dominik.deepuninstaller";
const PAGE_SIZE: usize = 50;
const COL_SELECTED: u32 = 0;
const COL_NAME: u32 = 1;
const COL_SOURCE: u32 = 2;
const COL_KIND: u32 = 3;
const COL_VERSION: u32 = 4;
const COL_SIZE: u32 = 5;
const COL_STATUS: u32 = 6;
const COL_ID: u32 = 7;

#[derive(Clone, Copy, Eq, PartialEq)]
enum SortKey {
    Name,
    Size,
}

struct UiState {
    services: Arc<AppServices>,
    packages: Vec<InstalledPackage>,
    filtered: Vec<InstalledPackage>,
    selected: HashSet<String>,
    page: usize,
    sort_by: SortKey,
    sort_ascending: bool,
    loading: bool,
}

struct Widgets {
    window: ApplicationWindow,
    model: ListStore,
    search: SearchEntry,
    source: ComboBoxText,
    kind: ComboBoxText,
    install: ComboBoxText,
    status: Label,
    stats: [Label; 3],
    page_label: Label,
    previous: Button,
    next: Button,
    select_all: Button,
    clear_selection: Button,
    uninstall: Button,
    selection_label: Label,
    dialogs: Rc<RefCell<Vec<Rc<UninstallDialog>>>>,
}

fn main() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Tokio-Runtime konnte nicht gestartet werden");
    let _guard = runtime.enter();

    let application = Application::new(Some(APP_ID), gtk::gio::ApplicationFlags::empty());
    application.connect_startup(|_| {
        let provider = gtk::CssProvider::new();
        match provider.load_from_data(include_bytes!("workspace.css")) {
            Ok(()) => {
                if let Some(screen) = gtk::gdk::Screen::default() {
                    gtk::StyleContext::add_provider_for_screen(
                        &screen,
                        &provider,
                        gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
                    );
                }
            }
            Err(error) => eprintln!("Oberflächenstil konnte nicht geladen werden: {error}"),
        }
    });
    application.connect_activate(|application| {
        build_ui(application, Arc::new(AppServices::default()));
    });
    application.run();
}

fn build_ui(application: &Application, services: Arc<AppServices>) -> ApplicationWindow {
    let window = ApplicationWindow::builder()
        .application(application)
        .title("Deep Uninstaller")
        .default_width(1180)
        .default_height(760)
        .build();

    let root = Box::new(Orientation::Horizontal, 0);
    root.style_context().add_class("du-workspace");
    let sidebar = Box::new(Orientation::Vertical, 4);
    sidebar.style_context().add_class("rail");
    sidebar.set_width_request(215);

    let identity = Box::new(Orientation::Horizontal, 9);
    identity.set_margin_bottom(16);
    let brand_icon =
        gtk::Image::from_icon_name(Some("package-x-generic-symbolic"), gtk::IconSize::Menu);
    brand_icon.style_context().add_class("brand-icon");
    let brand_text = Box::new(Orientation::Vertical, 2);
    brand_text.pack_start(&styled_label("Deep Uninstaller", "brand"), false, false, 0);
    brand_text.pack_start(&styled_label("Paketverwaltung", "caption"), false, false, 0);
    identity.pack_start(&brand_icon, false, false, 0);
    identity.pack_start(&brand_text, true, true, 0);
    sidebar.pack_start(&identity, false, false, 0);

    sidebar.pack_start(&styled_label("ÜBERSICHT", "section-label"), false, false, 4);
    let all_button = nav_button(&sidebar, "Alle Pakete", "view-list-symbolic");
    let apps_button = nav_button(&sidebar, "Anwendungen", "view-grid-symbolic");
    let cleanup_button = nav_button(&sidebar, "System-Bereinigung", "edit-clear-symbolic");

    let tools_title = styled_label("WERKZEUGE", "section-label");
    tools_title.set_margin_top(12);
    sidebar.pack_start(&tools_title, false, false, 4);
    let local_install_button = nav_button(&sidebar, "Lokal installieren", "document-open-symbolic");
    let local_apps_button = nav_button(&sidebar, "Lokale Apps", "folder-symbolic");
    let repositories_button = nav_button(&sidebar, "Paketquellen", "folder-remote-symbolic");
    let residues_button = nav_button(&sidebar, "Konfigurationsreste", "user-trash-symbolic");
    let autoremove_button = nav_button(&sidebar, "Abhängigkeiten", "emblem-system-symbolic");

    let system = system_info();
    let system_card = Box::new(Orientation::Vertical, 3);
    system_card.style_context().add_class("system-card");
    system_card.set_margin_top(8);
    let system_name = styled_label(&system.os_name, "section-label");
    system_name.set_line_wrap(true);
    let location = styled_label(&format!("{} · {}", system.desktop, system.arch), "caption");
    system_card.pack_start(&system_name, false, false, 0);
    system_card.pack_start(&location, false, false, 0);
    sidebar.pack_end(&system_card, false, false, 0);

    let main = Box::new(Orientation::Vertical, 12);
    main.set_margin_top(19);
    main.set_margin_bottom(14);
    main.set_margin_start(22);
    main.set_margin_end(22);
    main.set_hexpand(true);

    let header = Box::new(Orientation::Horizontal, 12);
    let heading_block = Box::new(Orientation::Vertical, 2);
    heading_block.pack_start(
        &styled_label("PAKETVERWALTUNG", "section-label"),
        false,
        false,
        0,
    );
    heading_block.pack_start(
        &styled_label("Installierte Pakete", "page-title"),
        false,
        false,
        0,
    );
    header.pack_start(&heading_block, true, true, 0);
    let reload = Button::with_label("Neu laden");
    reload.set_image(Some(&gtk::Image::from_icon_name(
        Some("view-refresh-symbolic"),
        gtk::IconSize::Button,
    )));
    reload.set_always_show_image(true);
    reload.set_valign(gtk::Align::Center);
    header.pack_end(&reload, false, false, 0);
    main.pack_start(&header, false, false, 0);

    let metrics = Box::new(Orientation::Horizontal, 10);
    metrics.set_homogeneous(true);
    let stats = [
        metric_card(
            &metrics,
            "Installierte Pakete",
            "package-x-generic-symbolic",
        ),
        metric_card(&metrics, "Anwendungen", "view-grid-symbolic"),
        metric_card(&metrics, "Geschützte Pakete", "changes-prevent-symbolic"),
    ];
    main.pack_start(&metrics, false, false, 0);

    let toolbar = Box::new(Orientation::Horizontal, 8);
    let search = SearchEntry::new();
    search.set_placeholder_text(Some("Name, Beschreibung oder Version suchen …"));
    search.set_hexpand(true);
    toolbar.pack_start(&search, true, true, 0);

    let source = ComboBoxText::new();
    source.append(Some("all"), "Alle Quellen");
    source.append(Some("apt"), "APT");
    source.append(Some("flatpak"), "Flatpak");
    source.append(Some("snap"), "Snap");
    source.set_active_id(Some("all"));
    toolbar.pack_start(&source, false, false, 0);

    let kind = ComboBoxText::new();
    kind.append(Some("all"), "Alle Arten");
    kind.append(Some("application"), "Anwendungen");
    kind.append(Some("library"), "Bibliotheken");
    kind.append(Some("system"), "System");
    kind.set_active_id(Some("all"));
    toolbar.pack_start(&kind, false, false, 0);

    let install = ComboBoxText::new();
    install.append(Some("all"), "Jeder Status");
    install.append(Some("manual"), "Manuell");
    install.append(Some("auto"), "Automatisch");
    install.set_active_id(Some("all"));
    toolbar.pack_start(&install, false, false, 0);
    main.pack_start(&toolbar, false, false, 0);

    let selection_bar = Box::new(Orientation::Horizontal, 8);
    selection_bar.style_context().add_class("action-bar");
    let select_all = Button::with_label("Sichtbare auswählen");
    let clear_selection = Button::with_label("Auswahl aufheben");
    let selection_label = Label::new(Some("Keine Auswahl"));
    selection_label.set_xalign(0.0);
    selection_label
        .style_context()
        .add_class("selection-summary");
    selection_label.set_hexpand(true);
    let uninstall = Button::with_label("Tief deinstallieren");
    uninstall.set_sensitive(false);
    uninstall.style_context().add_class("destructive-action");
    selection_bar.pack_start(&select_all, false, false, 0);
    selection_bar.pack_start(&clear_selection, false, false, 0);
    selection_bar.pack_start(&selection_label, true, true, 0);
    selection_bar.pack_end(&uninstall, false, false, 0);

    let model = ListStore::new(&[
        bool::static_type(),
        String::static_type(),
        String::static_type(),
        String::static_type(),
        String::static_type(),
        String::static_type(),
        String::static_type(),
        String::static_type(),
    ]);
    let tree = TreeView::with_model(&model);
    tree.set_headers_visible(true);
    tree.set_enable_search(true);
    tree.set_search_column(COL_NAME as i32);

    let toggle = CellRendererToggle::new();
    toggle.set_activatable(true);
    let selected_column = TreeViewColumn::new();
    selected_column.set_title("");
    selected_column.set_sizing(gtk::TreeViewColumnSizing::Fixed);
    selected_column.set_fixed_width(36);
    gtk::prelude::CellLayoutExt::pack_start(&selected_column, &toggle, true);
    gtk::prelude::CellLayoutExt::add_attribute(
        &selected_column,
        &toggle,
        "active",
        COL_SELECTED as i32,
    );
    tree.append_column(&selected_column);

    let name_column = add_text_column(&tree, "Paket", COL_NAME, 250);
    name_column.set_expand(true);
    name_column.set_clickable(true);
    add_text_column(&tree, "Quelle", COL_SOURCE, 74);
    add_text_column(&tree, "Art", COL_KIND, 104);
    add_text_column(&tree, "Version", COL_VERSION, 130);
    let size_column = add_text_column(&tree, "Größe", COL_SIZE, 84);
    size_column.set_clickable(true);
    add_text_column(&tree, "Status", COL_STATUS, 100);

    let scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    scroll.set_policy(PolicyType::Automatic, PolicyType::Automatic);
    scroll.set_vexpand(true);
    scroll.style_context().add_class("package-frame");
    scroll.set_child(Some(&tree));
    main.pack_start(&scroll, true, true, 0);

    let pagination = Box::new(Orientation::Horizontal, 8);
    let status = styled_label("Bereit", "caption");
    status.set_xalign(0.0);
    status.set_hexpand(true);
    let previous = Button::with_label("Vorherige");
    let page_label = Label::new(Some("Seite 1 / 1"));
    let next = Button::with_label("Nächste");
    pagination.pack_start(&status, true, true, 0);
    pagination.pack_end(&next, false, false, 0);
    pagination.pack_end(&page_label, false, false, 0);
    pagination.pack_end(&previous, false, false, 0);
    main.pack_start(&pagination, false, false, 0);
    main.pack_start(&selection_bar, false, false, 0);

    let footer = Label::new(Some(
        "Nur bestätigte Aktionen fragen nach Root. Benutzerdaten werden nur nach Auswahl entfernt.",
    ));
    footer.set_xalign(0.0);
    footer.set_line_wrap(true);
    footer.style_context().add_class("caption");
    main.pack_start(&footer, false, false, 0);

    let rail_scroll = ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
    rail_scroll.set_policy(PolicyType::Never, PolicyType::Automatic);
    rail_scroll.set_child(Some(&sidebar));
    root.pack_start(&rail_scroll, false, false, 0);
    root.pack_start(&main, true, true, 0);
    window.set_child(Some(&root));

    let state = Rc::new(RefCell::new(UiState {
        services,
        packages: Vec::new(),
        filtered: Vec::new(),
        selected: HashSet::new(),
        page: 0,
        sort_by: SortKey::Name,
        sort_ascending: true,
        loading: false,
    }));
    let widgets = Rc::new(Widgets {
        window: window.clone(),
        model: model.clone(),
        search: search.clone(),
        source: source.clone(),
        kind: kind.clone(),
        install: install.clone(),
        status: status.clone(),
        stats: stats.clone(),
        page_label: page_label.clone(),
        previous: previous.clone(),
        next: next.clone(),
        select_all: select_all.clone(),
        clear_selection: clear_selection.clone(),
        uninstall: uninstall.clone(),
        selection_label: selection_label.clone(),
        dialogs: Rc::new(RefCell::new(Vec::new())),
    });

    connect_signals(&state, &widgets, &tree, &toggle);

    let name_sort_state = Rc::clone(&state);
    let name_sort_widgets = Rc::clone(&widgets);
    name_column.connect_clicked(move |_| {
        {
            let mut state_ref = name_sort_state.borrow_mut();
            if state_ref.sort_by == SortKey::Name {
                state_ref.sort_ascending = !state_ref.sort_ascending;
            } else {
                state_ref.sort_by = SortKey::Name;
                state_ref.sort_ascending = true;
            }
        }
        apply_filters(&name_sort_state, &name_sort_widgets);
    });
    let size_sort_state = Rc::clone(&state);
    let size_sort_widgets = Rc::clone(&widgets);
    size_column.connect_clicked(move |_| {
        {
            let mut state_ref = size_sort_state.borrow_mut();
            if state_ref.sort_by == SortKey::Size {
                state_ref.sort_ascending = !state_ref.sort_ascending;
            } else {
                state_ref.sort_by = SortKey::Size;
                state_ref.sort_ascending = false;
            }
        }
        apply_filters(&size_sort_state, &size_sort_widgets);
    });

    all_button.style_context().add_class("current-nav");
    let all_nav = all_button.clone();
    let apps_nav = apps_button.clone();
    widgets.kind.connect_changed(move |kind| {
        let active = kind.active_id();
        for (button, id) in [(&all_nav, "all"), (&apps_nav, "application")] {
            if active.as_deref() == Some(id) {
                button.style_context().add_class("current-nav");
            } else {
                button.style_context().remove_class("current-nav");
            }
        }
    });
    let nav_kind = widgets.kind.clone();
    all_button.connect_clicked(move |_| {
        nav_kind.set_active_id(Some("all"));
    });
    let nav_kind = widgets.kind.clone();
    apps_button.connect_clicked(move |_| {
        nav_kind.set_active_id(Some("application"));
    });
    let on_data_changed_state = Rc::clone(&state);
    let on_data_changed_widgets = Rc::clone(&widgets);
    let on_data_changed: Rc<dyn Fn()> =
        Rc::new(move || load_packages(&on_data_changed_state, &on_data_changed_widgets, true));

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    cleanup_button.connect_clicked(move |_| {
        cleanup::open_cleanup(&parent, Arc::clone(&services), Rc::clone(&on_complete));
    });

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    local_install_button.connect_clicked(move |_| {
        local::choose_and_open_local_install(
            &parent,
            Arc::clone(&services),
            Rc::clone(&on_complete),
        );
    });

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    local_apps_button.connect_clicked(move |_| {
        local::open_local_apps(&parent, Arc::clone(&services), Rc::clone(&on_complete));
    });

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    repositories_button.connect_clicked(move |_| {
        cleanup::open_repositories(&parent, Arc::clone(&services), Rc::clone(&on_complete));
    });

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    residues_button.connect_clicked(move |_| {
        cleanup::open_residues(&parent, Arc::clone(&services), Rc::clone(&on_complete));
    });

    let parent = window.clone();
    let services = Arc::clone(&state.borrow().services);
    let on_complete = Rc::clone(&on_data_changed);
    autoremove_button.connect_clicked(move |_| {
        cleanup::open_autoremove(&parent, Arc::clone(&services), Rc::clone(&on_complete));
    });

    let reload_state = Rc::clone(&state);
    let reload_widgets = Rc::clone(&widgets);
    reload.connect_clicked(move |_| load_packages(&reload_state, &reload_widgets, true));

    let close_services = Arc::clone(&state.borrow().services);
    let close_window = window.clone();
    window.connect_delete_event(move |_, _| {
        if close_services.any_operation_in_progress() {
            let dialog = MessageDialog::new(
                Some(&close_window),
                DialogFlags::MODAL,
                MessageType::Warning,
                ButtonsType::Close,
                "Bitte warten, bis der laufende Vorgang vollständig abgeschlossen ist.",
            );
            dialog.run();
            dialog.close();
            gtk::glib::Propagation::Stop
        } else {
            gtk::glib::Propagation::Proceed
        }
    });

    let shortcut_search = widgets.search.clone();
    window.connect_key_press_event(move |window, event| {
        let key = event.keyval();
        let control = event.state().contains(gtk::gdk::ModifierType::CONTROL_MASK);
        if key == gtk::gdk::keys::Key::from_name("slash") && !control {
            shortcut_search.grab_focus();
            return gtk::glib::Propagation::Stop;
        }
        if control && key == gtk::gdk::keys::Key::from_name("f") {
            shortcut_search.grab_focus();
            shortcut_search.select_region(0, -1);
            return gtk::glib::Propagation::Stop;
        }
        let _ = window;
        gtk::glib::Propagation::Proceed
    });

    root.show_all();
    window.present();
    load_packages(&state, &widgets, false);
    window
}

fn styled_label(text: &str, class: &str) -> Label {
    let label = Label::new(Some(text));
    label.set_xalign(0.0);
    label.style_context().add_class(class);
    label
}

fn nav_button(sidebar: &Box, text: &str, icon: &str) -> Button {
    let button = Button::new();
    let row = Box::new(Orientation::Horizontal, 9);
    let icon = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Menu);
    let label = Label::new(Some(text));
    label.set_xalign(0.0);
    row.pack_start(&icon, false, false, 0);
    row.pack_start(&label, true, true, 0);
    button.set_child(Some(&row));
    if let Some(accessible) = button.accessible() {
        accessible.set_name(text);
    }
    sidebar.pack_start(&button, false, false, 0);
    button
}

fn metric_card(row: &Box, title: &str, icon: &str) -> Label {
    let card = Box::new(Orientation::Horizontal, 10);
    card.style_context().add_class("metric-card");
    let icon = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Menu);
    icon.style_context().add_class("metric-icon");
    icon.set_valign(gtk::Align::Center);
    let labels = Box::new(Orientation::Vertical, 1);
    labels.pack_start(&styled_label(title, "caption"), false, false, 0);
    let value = styled_label("—", "metric-value");
    labels.pack_start(&value, false, false, 0);
    card.pack_start(&icon, false, false, 0);
    card.pack_start(&labels, true, true, 0);
    row.pack_start(&card, true, true, 0);
    value
}

fn add_text_column(tree: &TreeView, title: &str, column: u32, width: i32) -> TreeViewColumn {
    let renderer = CellRendererText::new();
    renderer.set_ellipsize(gtk::pango::EllipsizeMode::End);
    let view_column = TreeViewColumn::new();
    view_column.set_title(title);
    view_column.set_sizing(gtk::TreeViewColumnSizing::Fixed);
    view_column.set_fixed_width(width);
    view_column.set_resizable(true);
    gtk::prelude::CellLayoutExt::pack_start(&view_column, &renderer, true);
    gtk::prelude::CellLayoutExt::add_attribute(&view_column, &renderer, "text", column as i32);
    tree.append_column(&view_column);
    view_column
}

fn connect_signals(
    state: &Rc<RefCell<UiState>>,
    widgets: &Rc<Widgets>,
    tree: &TreeView,
    toggle: &CellRendererToggle,
) {
    let search_state = Rc::clone(state);
    let search_widgets = Rc::clone(widgets);
    widgets
        .search
        .connect_search_changed(move |_| apply_filters(&search_state, &search_widgets));

    for combo in [&widgets.source, &widgets.kind, &widgets.install] {
        let filter_state = Rc::clone(state);
        let filter_widgets = Rc::clone(widgets);
        combo.connect_changed(move |_| apply_filters(&filter_state, &filter_widgets));
    }

    let services = Arc::clone(&state.borrow().services);
    widgets.window.connect_destroy(move |_| {
        services.local.cleanup_staging_sync();
    });

    let row_state = Rc::clone(state);
    let row_widgets = Rc::clone(widgets);
    tree.connect_row_activated(move |tree, path, _| {
        let Some(model) = tree.model() else { return };
        let Some(iter) = model.iter_from_string(&path.to_string()) else {
            return;
        };
        let id = model
            .value(&iter, COL_ID as i32)
            .get::<String>()
            .unwrap_or_default();
        let package = row_state
            .borrow()
            .packages
            .iter()
            .find(|package| package.id == id)
            .cloned();
        if let Some(package) = package {
            show_package_details(&row_widgets.window, &package);
        }
    });

    let toggle_state = Rc::clone(state);
    let toggle_widgets = Rc::clone(widgets);
    let toggle_model = widgets.model.clone();
    toggle.connect_toggled(move |_, path| {
        let Some(iter) = toggle_model.iter_from_string(&path.to_string()) else {
            return;
        };
        let current = toggle_model
            .value(&iter, COL_SELECTED as i32)
            .get::<bool>()
            .unwrap_or(false);
        let id = toggle_model
            .value(&iter, COL_ID as i32)
            .get::<String>()
            .unwrap_or_default();
        let protected = toggle_state
            .borrow()
            .packages
            .iter()
            .find(|package| package.id == id)
            .is_some_and(|package| package.is_protected);
        if protected {
            toggle_model.set(&iter, &[(COL_SELECTED, &false)]);
            return;
        }
        let mut state_ref = toggle_state.borrow_mut();
        if !current && state_ref.selected.len() >= 25 {
            toggle_widgets
                .status
                .set_text("Maximal 25 Pakete können gleichzeitig ausgewählt werden.");
            return;
        }
        if current {
            state_ref.selected.remove(&id);
        } else {
            state_ref.selected.insert(id);
        }
        toggle_model.set(&iter, &[(COL_SELECTED, &!current)]);
        drop(state_ref);
        update_selection_ui(&toggle_widgets, &toggle_state);
    });

    let all_state = Rc::clone(state);
    let all_widgets = Rc::clone(widgets);
    widgets.select_all.connect_clicked(move |_| {
        let mut state_ref = all_state.borrow_mut();
        let start = state_ref.page.saturating_mul(PAGE_SIZE);
        let end = (start + PAGE_SIZE).min(state_ref.filtered.len());
        let mut to_add = Vec::new();
        for package in &state_ref.filtered[start..end] {
            if package.is_protected {
                continue;
            }
            if state_ref.selected.len() + to_add.len() >= 25 {
                break;
            }
            to_add.push(package.id.clone());
        }
        state_ref.selected.extend(to_add);
        drop(state_ref);
        rebuild_model(&all_state, &all_widgets);
    });

    let clear_state = Rc::clone(state);
    let clear_widgets = Rc::clone(widgets);
    widgets.clear_selection.connect_clicked(move |_| {
        clear_state.borrow_mut().selected.clear();
        rebuild_model(&clear_state, &clear_widgets);
    });

    let uninstall_state = Rc::clone(state);
    let uninstall_widgets = Rc::clone(widgets);
    widgets.uninstall.connect_clicked(move |_| {
        let packages = {
            let state_ref = uninstall_state.borrow();
            state_ref
                .packages
                .iter()
                .filter(|package| state_ref.selected.contains(&package.id))
                .cloned()
                .collect::<Vec<_>>()
        };
        if packages.is_empty() {
            return;
        }
        let on_complete_state = Rc::clone(&uninstall_state);
        let on_complete_widgets = Rc::clone(&uninstall_widgets);
        let on_complete =
            Rc::new(move || load_packages(&on_complete_state, &on_complete_widgets, true));
        let services = Arc::clone(&uninstall_state.borrow().services);
        let dialog =
            UninstallDialog::new(&uninstall_widgets.window, services, packages, on_complete);
        uninstall_widgets.dialogs.borrow_mut().push(dialog);
    });

    let previous_state = Rc::clone(state);
    let previous_widgets = Rc::clone(widgets);
    widgets.previous.connect_clicked(move |_| {
        if previous_state.borrow().page > 0 {
            previous_state.borrow_mut().page -= 1;
            rebuild_model(&previous_state, &previous_widgets);
        }
    });
    let next_state = Rc::clone(state);
    let next_widgets = Rc::clone(widgets);
    widgets.next.connect_clicked(move |_| {
        let page_count = next_state
            .borrow()
            .filtered
            .len()
            .div_ceil(PAGE_SIZE)
            .max(1);
        if next_state.borrow().page + 1 < page_count {
            next_state.borrow_mut().page += 1;
            rebuild_model(&next_state, &next_widgets);
        }
    });
}

fn load_packages(state: &Rc<RefCell<UiState>>, widgets: &Rc<Widgets>, force: bool) {
    if state.borrow().loading {
        return;
    }
    state.borrow_mut().loading = true;
    widgets.status.set_text("Paketliste wird gelesen …");
    let services = Arc::clone(&state.borrow().services);
    let (sender, receiver) = std::sync::mpsc::channel();
    tokio::spawn(async move {
        let result = services.packages.list(force).await;
        let _ = sender.send(result);
    });

    let state = Rc::clone(state);
    let widgets = Rc::clone(widgets);
    glib::timeout_add_local(
        std::time::Duration::from_millis(50),
        move || match receiver.try_recv() {
            Ok(result) => {
                state.borrow_mut().loading = false;
                match result {
                    Ok(result) => {
                        let packages = result.packages;
                        let counts = [
                            packages.len(),
                            packages
                                .iter()
                                .filter(|package| package.kind == PackageKind::Application)
                                .count(),
                            packages
                                .iter()
                                .filter(|package| package.is_protected)
                                .count(),
                        ];
                        for (label, count) in widgets.stats.iter().zip(counts) {
                            label.set_text(&count.to_string());
                        }
                        state.borrow_mut().packages = packages;
                        state.borrow_mut().selected.clear();
                        apply_filters(&state, &widgets);
                        widgets.status.set_text("Paketliste aktualisiert.");
                    }
                    Err(error) => {
                        widgets.status.set_text(&format!("Fehler: {error}"));
                        show_error(&widgets.window, &error.to_string());
                    }
                }
                glib::ControlFlow::Break
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => glib::ControlFlow::Continue,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => glib::ControlFlow::Break,
        },
    );
}

fn apply_filters(state: &Rc<RefCell<UiState>>, widgets: &Rc<Widgets>) {
    let query = widgets.search.text().to_string().to_lowercase();
    let source_filter = widgets
        .source
        .active_id()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| "all".to_string());
    let kind_filter = widgets
        .kind
        .active_id()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| "all".to_string());
    let install_filter = widgets
        .install
        .active_id()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| "all".to_string());
    let mut state_ref = state.borrow_mut();
    state_ref.filtered = state_ref
        .packages
        .iter()
        .filter(|package| {
            if source_filter != "all" && package.source.as_str() != source_filter {
                return false;
            }
            if kind_filter != "all" && kind_filter_id(package.kind) != kind_filter {
                return false;
            }
            if install_filter == "manual" && !package.is_manual {
                return false;
            }
            if install_filter == "auto" && package.is_manual {
                return false;
            }
            if query.is_empty() {
                return true;
            }
            [
                package.name.as_str(),
                package.display_name.as_str(),
                package.description.as_str(),
                package.section.as_str(),
                package.version.as_str(),
            ]
            .join(" ")
            .to_lowercase()
            .contains(&query)
        })
        .cloned()
        .collect();
    let sort_by = state_ref.sort_by;
    let sort_ascending = state_ref.sort_ascending;
    state_ref.filtered.sort_by(|first, second| {
        let ordering = match sort_by {
            SortKey::Name => first
                .display_name
                .to_lowercase()
                .cmp(&second.display_name.to_lowercase()),
            SortKey::Size => first.size_bytes.cmp(&second.size_bytes),
        };
        if sort_ascending {
            ordering
        } else {
            ordering.reverse()
        }
    });
    state_ref.page = 0;
    drop(state_ref);
    rebuild_model(state, widgets);
}

fn rebuild_model(state: &Rc<RefCell<UiState>>, widgets: &Rc<Widgets>) {
    let mut state = state.borrow_mut();
    let page_count = state.filtered.len().div_ceil(PAGE_SIZE).max(1);
    if state.page >= page_count {
        state.page = page_count - 1;
    }
    let start = state.page * PAGE_SIZE;
    let end = (start + PAGE_SIZE).min(state.filtered.len());
    widgets.model.clear();
    for package in &state.filtered[start..end] {
        let selected = state.selected.contains(&package.id);
        let status = if package.is_protected {
            "Geschützt"
        } else if package.is_manual {
            "Manuell"
        } else {
            "Automatisch"
        };
        widgets.model.insert_with_values(
            None,
            &[
                (COL_SELECTED, &selected),
                (COL_NAME, &package.display_name),
                (COL_SOURCE, &package.source.as_str().to_string()),
                (COL_KIND, &kind_label(package.kind).to_string()),
                (COL_VERSION, &package.version),
                (COL_SIZE, &format_bytes(package.size_bytes)),
                (COL_STATUS, &status.to_string()),
                (COL_ID, &package.id),
            ],
        );
    }
    widgets
        .page_label
        .set_text(&format!("Seite {} / {}", state.page + 1, page_count));
    widgets.previous.set_sensitive(state.page > 0);
    widgets.next.set_sensitive(state.page + 1 < page_count);
    let selected_count = state.selected.len();
    let selected_size = state
        .packages
        .iter()
        .filter(|package| state.selected.contains(&package.id))
        .map(|package| package.size_bytes)
        .sum::<u64>();
    widgets.selection_label.set_text(&format!(
        "{selected_count} ausgewählt · {}",
        format_bytes(selected_size)
    ));
    widgets.uninstall.set_sensitive(selected_count > 0);
    widgets.select_all.set_sensitive(!state.filtered.is_empty());
    widgets.clear_selection.set_sensitive(selected_count > 0);
}

fn update_selection_ui(widgets: &Rc<Widgets>, state: &Rc<RefCell<UiState>>) {
    let state = state.borrow();
    let selected_count = state.selected.len();
    let selected_size = state
        .packages
        .iter()
        .filter(|package| state.selected.contains(&package.id))
        .map(|package| package.size_bytes)
        .sum::<u64>();
    widgets.selection_label.set_text(&format!(
        "{selected_count} ausgewählt · {}",
        format_bytes(selected_size)
    ));
    widgets.uninstall.set_sensitive(selected_count > 0);
    widgets.clear_selection.set_sensitive(selected_count > 0);
}

fn kind_filter_id(kind: PackageKind) -> &'static str {
    match kind {
        PackageKind::Application => "application",
        PackageKind::Library => "library",
        PackageKind::System => "system",
    }
}

fn kind_label(kind: PackageKind) -> &'static str {
    match kind {
        PackageKind::Application => "Anwendung",
        PackageKind::Library => "Bibliothek",
        PackageKind::System => "System",
    }
}

fn show_package_details(parent: &ApplicationWindow, package: &InstalledPackage) {
    let status = if package.is_protected {
        "Geschützt"
    } else if package.is_manual {
        "Manuell installiert"
    } else {
        "Automatische Abhängigkeit"
    };
    let text = format!(
        "{}\n{} · {}\n\n{} · {} · {}\n{}\n\n{}\n\nHomepage: {}",
        package.display_name,
        package.name,
        package.version,
        package.source.as_str().to_uppercase(),
        kind_label(package.kind),
        format_bytes(package.size_bytes),
        status,
        package.description,
        if package.homepage.is_empty() {
            "—"
        } else {
            &package.homepage
        }
    );
    let dialog = MessageDialog::new(
        Some(parent),
        DialogFlags::MODAL,
        MessageType::Info,
        ButtonsType::Close,
        &text,
    );
    dialog.run();
    dialog.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a display; run under xvfb-run"]
    fn startup_maps_package_list_and_search() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = runtime.enter();
        let application = Application::new(Some(APP_ID), gtk::gio::ApplicationFlags::NON_UNIQUE);
        application
            .register(None::<&gtk::gio::Cancellable>)
            .unwrap();
        let window = build_ui(&application, Arc::new(AppServices::default()));

        fn has_mapped_widget<T: gtk::glib::types::StaticType>(widget: &gtk::Widget) -> bool {
            (widget.is::<T>() && widget.is_mapped())
                || widget
                    .downcast_ref::<gtk::Container>()
                    .is_some_and(|container| {
                        container.children().iter().any(has_mapped_widget::<T>)
                    })
        }

        let content = window.child().expect("main window has no content");
        assert!(window.is_mapped(), "main window is not shown");
        fn has_dashboard_button(widget: &gtk::Widget) -> bool {
            (widget.is::<Button>()
                && widget
                    .accessible()
                    .and_then(|object| object.name())
                    .as_deref()
                    == Some("System-Dashboard"))
                || widget
                    .downcast_ref::<gtk::Container>()
                    .is_some_and(|container| container.children().iter().any(has_dashboard_button))
        }
        assert!(
            !has_dashboard_button(&content),
            "dashboard must not be linked"
        );
        fn count_metric_cards(widget: &gtk::Widget) -> usize {
            usize::from(widget.is_mapped() && widget.style_context().has_class("metric-card"))
                + widget
                    .downcast_ref::<gtk::Container>()
                    .map_or(0, |container| {
                        container.children().iter().map(count_metric_cards).sum()
                    })
        }
        assert_eq!(
            count_metric_cards(&content),
            3,
            "overview cards are not shown"
        );
        assert!(
            has_mapped_widget::<TreeView>(&content),
            "package list is not shown"
        );
        assert!(
            has_mapped_widget::<SearchEntry>(&content),
            "search field is not shown"
        );
    }
}
