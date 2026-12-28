//! Domain-organized Tauri command routing modules.
//!
//! All modules are glob re-exported (`pub use ...::*;`) so Tauri's generated
//! `__cmd__*` items remain visible under `commands::*` without breaking any
//! frontend IPC command name.

mod allegro_auto_refdes_cmds;
mod allegro_cmds;
mod allegro_dc_ir_cmds;
mod allegro_layout_cmds;
mod allegro_qa_cmds;
mod allegro_route_copy_cmds;
mod allegro_stackup_cmds;
mod bridge_cmds;
mod capture_cmds;
mod lcsc_cmds;
mod system_cmds;
mod window_cmds;

pub use allegro_auto_refdes_cmds::*;
pub use allegro_cmds::*;
pub use allegro_dc_ir_cmds::*;
pub use allegro_layout_cmds::*;
pub use allegro_qa_cmds::*;
pub use allegro_route_copy_cmds::*;
pub use allegro_stackup_cmds::*;
pub use bridge_cmds::*;
pub use capture_cmds::*;
pub use lcsc_cmds::*;
pub use system_cmds::*;
pub use window_cmds::*;
