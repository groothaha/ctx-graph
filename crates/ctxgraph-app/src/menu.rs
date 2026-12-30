//! Native context menus (step 4b). The page describes a menu as JSON; it is shown with the OS's own menu
//! (keyboard navigation, check marks, submenus), and the chosen item's id comes back as a "menu" event.
//!
//! Item: {id, label, enabled?, checked?, items?: [...]} — `checked` makes a check item, `items` a submenu;
//! {sep: true} is a separator.

use crate::Out;
use serde_json::Value;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, LogicalPosition, Manager, Runtime};

enum Built<R: Runtime> {
    Item(MenuItem<R>),
    Check(CheckMenuItem<R>),
    Sub(Submenu<R>),
    Sep(PredefinedMenuItem<R>),
}

impl<R: Runtime> Built<R> {
    fn as_item(&self) -> &dyn IsMenuItem<R> {
        match self {
            Built::Item(i) => i,
            Built::Check(i) => i,
            Built::Sub(i) => i,
            Built::Sep(i) => i,
        }
    }
}

fn build<R: Runtime>(app: &tauri::AppHandle<R>, v: &Value) -> tauri::Result<Built<R>> {
    if v.get("sep").and_then(Value::as_bool) == Some(true) {
        return Ok(Built::Sep(PredefinedMenuItem::separator(app)?));
    }
    let id = v.get("id").and_then(Value::as_str).unwrap_or("");
    let label = v.get("label").and_then(Value::as_str).unwrap_or("");
    let enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    if let Some(items) = v.get("items").and_then(Value::as_array) {
        let sub = Submenu::with_id(app, id, label, enabled && !items.is_empty())?;
        for it in items {
            sub.append(build(app, it)?.as_item())?;
        }
        return Ok(Built::Sub(sub));
    }
    if let Some(checked) = v.get("checked").and_then(Value::as_bool) {
        return Ok(Built::Check(CheckMenuItem::with_id(app, id, label, enabled, checked, None::<&str>)?));
    }
    Ok(Built::Item(MenuItem::with_id(app, id, label, enabled, None::<&str>)?))
}

/// Show `items` at the pointer, or at (x, y) in the window (a menu opened from the keyboard)
#[tauri::command]
pub fn popup_menu(window: tauri::Window, items: Vec<Value>, x: Option<f64>, y: Option<f64>) -> Out<()> {
    let app = window.app_handle().clone();
    let run = || -> tauri::Result<()> {
        let menu = Menu::new(&app)?;
        for it in &items {
            menu.append(build(&app, it)?.as_item())?;
        }
        match (x, y) {
            (Some(x), Some(y)) => window.popup_menu_at(&menu, LogicalPosition::new(x, y)),
            _ => window.popup_menu(&menu),
        }
    };
    run().map_err(|e| e.to_string())
}

/// For the builder: every menu choice goes to the page
pub fn forward<R: Runtime>(app: &tauri::AppHandle<R>, e: tauri::menu::MenuEvent) {
    let _ = app.emit("menu", e.id().0.clone());
}
