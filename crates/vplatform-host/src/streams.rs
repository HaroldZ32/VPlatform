use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub(crate) struct StreamIds(Mutex<BTreeSet<u32>>);

impl StreamIds {
    pub(crate) fn reserve(
        self: &Arc<Self>,
        requested: Option<u32>,
        next: &AtomicU32,
        minimum: u32,
    ) -> Result<StreamLease, (i32, String)> {
        let mut active = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let id = match requested {
            Some(id) if id < minimum => {
                return Err((-32602, format!("stream_id must be >= {minimum}")));
            }
            Some(id) if !active.insert(id) => {
                return Err((-32602, format!("stream_id {id} is already in use")));
            }
            Some(id) => id,
            None => loop {
                let id = next.fetch_add(1, Ordering::Relaxed);
                if id < minimum {
                    return Err((-32000, "stream ID counter exhausted".to_string()));
                }
                if active.insert(id) {
                    break id;
                }
            },
        };
        Ok(StreamLease {
            ids: Arc::clone(self),
            id,
        })
    }
}

pub(crate) struct StreamLease {
    ids: Arc<StreamIds>,
    pub(crate) id: u32,
}

impl Drop for StreamLease {
    fn drop(&mut self) {
        let mut active = self.ids.0.lock().unwrap_or_else(|e| e.into_inner());
        active.remove(&self.id);
    }
}
