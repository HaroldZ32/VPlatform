//! Pure-Rust `wellen` waveform backend (VCD / FST / GHW) with lazy on-demand signal loading.

use crate::WaveBackend;
use crate::lod::{LodFrame, build_and_encode_bounded_lod_frame};
use crate::types::{
    BitSliceQuery, ScopePrefixMap, SignalTrackTransitions, ValueFormat, ViewportLodRequest,
    WaveError, WaveScope, WaveSignalMeta, WaveSummary, extract_bit_slice, format_logic_bits,
    split_signal_bit_slice,
};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Instant;
use wellen::viewers::{read_body, read_header_from_file};
use wellen::{
    FileFormat, Hierarchy, LoadOptions, ScopeRef, Signal, SignalRef, SignalSource, SignalValue,
    TimeTable, TimeTableIdx, Timescale, TimescaleUnit, VarRef,
};

pub struct WellenWaveBackend {
    summary: WaveSummary,
    hierarchy: Hierarchy,
    source: SignalSource,
    time_table: TimeTable,
    timescale_fs: u128,
    scopes: Vec<WaveScope>,
    scope_children: HashMap<String, Vec<usize>>,
    signals: Vec<WaveSignalMeta>,
    path_to_signal: HashMap<String, (usize, VarRef, SignalRef)>,
    loaded_signals: HashMap<SignalRef, Signal>,
}

impl WellenWaveBackend {
    pub fn open(session_id: String, path: &Path) -> Result<Self, WaveError> {
        let start = Instant::now();
        let opts = LoadOptions {
            multi_thread: true,
            remove_scopes_with_empty_name: false,
        };
        let header = read_header_from_file(path, &opts)
            .map_err(|e| WaveError::Parse(format!("failed to read waveform header: {e}")))?;
        let file_format = header.file_format;
        let hierarchy = header.hierarchy;
        let body = read_body(header.body, &hierarchy, None)
            .map_err(|e| WaveError::Parse(format!("failed to read waveform body: {e}")))?;

        let (timescale_str, timescale_fs) = resolve_timescale(hierarchy.timescale());
        let time_table = body.time_table;
        let min_time_ps = time_table
            .first()
            .map(|&t| raw_to_ps(t, timescale_fs))
            .unwrap_or(0);
        let max_time_ps = time_table
            .last()
            .map(|&t| raw_to_ps(t, timescale_fs))
            .unwrap_or(0);

        let mut scopes = Vec::new();
        let mut scope_children: HashMap<String, Vec<usize>> = HashMap::new();
        let mut signals = Vec::new();
        let mut path_to_signal = HashMap::new();

        for top_scope in hierarchy.scopes() {
            index_scope_recursive(
                &hierarchy,
                top_scope,
                "",
                &mut scopes,
                &mut scope_children,
                &mut signals,
                &mut path_to_signal,
            );
        }
        // Also collect any top-level variables outside scopes.
        for var_ref in hierarchy.vars() {
            index_var(&hierarchy, var_ref, "", &mut signals, &mut path_to_signal);
        }

        let format_str = match file_format {
            FileFormat::Vcd => "vcd",
            FileFormat::Fst => "fst",
            FileFormat::Ghw => "ghw",
            FileFormat::Unknown => "unknown",
        }
        .to_string();

        let index_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let summary = WaveSummary {
            session_id,
            path: path.to_string_lossy().to_string(),
            format: format_str,
            backend_id: "builtin-wellen".to_string(),
            timescale: timescale_str,
            timescale_fs: u64::try_from(timescale_fs).unwrap_or(u64::MAX),
            timescale_ps: u64::try_from(timescale_fs / 1000).unwrap_or(u64::MAX),
            min_time_ps,
            max_time_ps,
            scope_count: scopes.len(),
            signal_count: signals.len(),
            index_ms,
        };

        Ok(Self {
            summary,
            hierarchy,
            source: body.source,
            time_table,
            timescale_fs,
            scopes,
            scope_children,
            signals,
            path_to_signal,
            loaded_signals: HashMap::new(),
        })
    }

    fn ensure_signals_loaded(&mut self, refs: &[SignalRef]) {
        let mut missing: Vec<SignalRef> = refs
            .iter()
            .copied()
            .filter(|r| !self.loaded_signals.contains_key(r))
            .collect();
        missing.sort_by_key(|r| r.index());
        missing.dedup();
        if missing.is_empty() {
            return;
        }
        let loaded = self.source.load_signals(&missing, &self.hierarchy, true);
        for (sig_ref, signal) in loaded {
            self.loaded_signals.insert(sig_ref, signal);
        }
    }

    fn time_table_idx_at_or_before(&self, time_ps: u64) -> Option<TimeTableIdx> {
        if self.time_table.is_empty() {
            return None;
        }
        // Compare in exact femtoseconds (`u128`) before rounding to picoseconds so sub-ps
        // timescales (e.g. 100fs) never select a future tick such as 500fs when querying 0ps.
        let target_fs = ps_to_fs(time_ps);
        let count = self
            .time_table
            .partition_point(|&raw_t| raw_to_fs(raw_t, self.timescale_fs) <= target_fs);
        if count == 0 {
            None
        } else {
            u32::try_from(count - 1).ok()
        }
    }

    fn resolve_query_path(
        &self,
        raw_path: &str,
        scope_map: Option<&ScopePrefixMap>,
    ) -> Option<(usize, SignalRef, Option<BitSliceQuery>, u32)> {
        let find = |path: &str| {
            if let Some(&entry) = self.path_to_signal.get(path.trim()) {
                return Some((entry, None));
            }
            let (base, slice) = split_signal_bit_slice(path);
            Some((*self.path_to_signal.get(base)?, slice))
        };
        let ((sig_idx, var_ref, sig_ref), slice) = scope_map
            .and_then(|map| find(&map.rtl_to_wave(raw_path)))
            .or_else(|| find(raw_path))?;
        let meta = &self.signals[sig_idx];
        let width = match slice {
            Some(slice) => {
                let var = &self.hierarchy[var_ref];
                if var.is_real() || var.is_string() {
                    return None;
                }
                slice.width(meta.width, meta.index_range)?
            }
            None => meta.width,
        };
        Some((sig_idx, sig_ref, slice, width))
    }

    fn format_value(
        val: SignalValue<'_>,
        meta: &WaveSignalMeta,
        slice: Option<BitSliceQuery>,
        width: u32,
        format: ValueFormat,
    ) -> Option<String> {
        if let Some(slice) = slice {
            let bits = val.to_bit_string()?;
            let sliced = extract_bit_slice(&bits, meta.index_range, slice)?;
            return Some(format_logic_bits(&sliced, width, format));
        }
        Some(match val {
            SignalValue::Real(r) => format!("{r}"),
            SignalValue::String(s) => s.to_string(),
            other => format_logic_bits(
                &other.to_bit_string().unwrap_or_else(|| "X".to_string()),
                width,
                format,
            ),
        })
    }
}

impl WaveBackend for WellenWaveBackend {
    fn summary(&self) -> WaveSummary {
        self.summary.clone()
    }

    fn list_scopes(&self, parent_path: Option<&str>) -> Result<Vec<WaveScope>, WaveError> {
        let key = parent_path.unwrap_or("").trim_matches('.');
        let Some(indices) = self.scope_children.get(key) else {
            return Ok(Vec::new());
        };
        Ok(indices.iter().map(|&i| self.scopes[i].clone()).collect())
    }

    fn list_signals(
        &self,
        scope_path: Option<&str>,
        filter: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError> {
        let scope_prefix = scope_path
            .map(|s| s.trim_matches('.'))
            .filter(|s| !s.is_empty());
        let filter_lower = filter
            .map(|f| f.to_ascii_lowercase())
            .filter(|f| !f.is_empty());

        let mut matched: Vec<&WaveSignalMeta> = self
            .signals
            .iter()
            .filter(|sig| {
                if let Some(prefix) = scope_prefix {
                    let expected_parent =
                        sig.full_path.rsplit_once('.').map(|(p, _)| p).unwrap_or("");
                    if expected_parent != prefix {
                        return false;
                    }
                }
                if let Some(ref f) = filter_lower
                    && !sig.full_path.to_ascii_lowercase().contains(f)
                {
                    return false;
                }
                true
            })
            .collect();
        matched.sort_by(|a, b| a.full_path.cmp(&b.full_path));
        let total = matched.len();
        let page = matched
            .into_iter()
            .skip(offset)
            .take(limit)
            .cloned()
            .collect();
        Ok((total, page))
    }

    fn query_values_at_time(
        &mut self,
        paths: &[String],
        time_ps: u64,
        scope_map: Option<&ScopePrefixMap>,
        format: ValueFormat,
    ) -> Result<BTreeMap<String, String>, WaveError> {
        let mut resolved = Vec::with_capacity(paths.len());
        let mut needed_refs = Vec::with_capacity(paths.len());
        for p in paths {
            if let Some(entry @ (_, sig_ref, _, _)) = self.resolve_query_path(p, scope_map) {
                needed_refs.push(sig_ref);
                resolved.push((p.clone(), Some(entry)));
            } else {
                resolved.push((p.clone(), None));
            }
        }
        self.ensure_signals_loaded(&needed_refs);

        let Some(time_idx) = self.time_table_idx_at_or_before(time_ps) else {
            return Ok(BTreeMap::new());
        };

        let mut out = BTreeMap::new();
        for (orig_path, entry) in resolved {
            let Some((sig_idx, sig_ref, slice, width)) = entry else {
                continue;
            };
            let Some(signal) = self.loaded_signals.get(&sig_ref) else {
                continue;
            };
            let Some(offset) = signal.get_offset(time_idx) else {
                continue;
            };
            // Always pick the final settled delta-cycle value at `time_idx`.
            let elem = offset.elements.saturating_sub(1);
            let val = signal.get_value_at(&offset, elem);
            let meta = &self.signals[sig_idx];
            if let Some(value) = Self::format_value(val, meta, slice, width, format) {
                out.insert(orig_path, value);
            }
        }
        Ok(out)
    }

    fn query_viewport_lod(
        &mut self,
        req: &ViewportLodRequest,
    ) -> Result<(LodFrame, Vec<u8>), WaveError> {
        let mut resolved = Vec::with_capacity(req.paths.len());
        let mut needed_refs = Vec::with_capacity(req.paths.len());
        for p in &req.paths {
            if let Some(entry @ (_, sig_ref, _, _)) =
                self.resolve_query_path(p, req.scope_map.as_ref())
            {
                needed_refs.push(sig_ref);
                resolved.push((p.clone(), Some(entry)));
            } else {
                resolved.push((p.clone(), None));
            }
        }
        self.ensure_signals_loaded(&needed_refs);

        let start_idx_opt = self.time_table_idx_at_or_before(req.start_time_ps);
        let mut track_inputs = Vec::with_capacity(resolved.len());

        for (i, (orig_path, entry)) in resolved.into_iter().enumerate() {
            let Some((sig_idx, sig_ref, slice, width)) = entry else {
                track_inputs.push(SignalTrackTransitions {
                    handle_id: u32::try_from(i).unwrap_or(0),
                    path: orig_path,
                    width: 1,
                    initial_value: None,
                    transitions: Vec::new(),
                });
                continue;
            };
            let meta = &self.signals[sig_idx];
            let Some(signal) = self.loaded_signals.get(&sig_ref) else {
                track_inputs.push(SignalTrackTransitions {
                    handle_id: meta.handle_id,
                    path: orig_path,
                    width,
                    initial_value: None,
                    transitions: Vec::new(),
                });
                continue;
            };

            let initial_value = start_idx_opt.and_then(|t_idx| {
                let offset = signal.get_offset(t_idx)?;
                let val = signal.get_value_at(&offset, offset.elements.saturating_sub(1));
                Self::format_value(val, meta, slice, width, req.format)
            });

            // Collect transitions strictly inside `(start_fs, end_fs]` using exact femtosecond binary
            // search on `time_indices()` so huge traces skip straight to the window in O(log N) and
            // sub-ps timescales never misclassify future ticks. Include ALL delta-cycle elements at
            // each timestamp so intermediate `0 -> X -> 1` glitches are preserved in LOD buckets.
            let start_fs = ps_to_fs(req.start_time_ps);
            let end_fs = ps_to_fs(req.end_time_ps);
            let time_indices = signal.time_indices();
            let first_pos = time_indices.partition_point(|&ti| {
                self.time_table
                    .get(ti as usize)
                    .map(|&raw| raw_to_fs(raw, self.timescale_fs) <= start_fs)
                    .unwrap_or(false)
            });

            let mut transitions = Vec::new();
            for &ti in &time_indices[first_pos..] {
                let Some(&raw_t) = self.time_table.get(ti as usize) else {
                    break;
                };
                let t_fs = raw_to_fs(raw_t, self.timescale_fs);
                if t_fs > end_fs {
                    break;
                }
                let mut t_ps = raw_to_ps(raw_t, self.timescale_fs);
                // Preserve sub-ps transitions occurring strictly after `start_fs` inside bucket 0.
                if t_fs > start_fs
                    && t_ps == req.start_time_ps
                    && req.end_time_ps > req.start_time_ps
                {
                    t_ps = req.start_time_ps.saturating_add(1);
                }
                if let Some(offset) = signal.get_offset(ti) {
                    let count = offset.elements.max(1);
                    for elem in 0..count {
                        let val = signal.get_value_at(&offset, elem);
                        if let Some(value) = Self::format_value(val, meta, slice, width, req.format)
                        {
                            transitions.push((t_ps, value));
                        }
                    }
                }
            }

            track_inputs.push(SignalTrackTransitions {
                handle_id: meta.handle_id,
                path: orig_path,
                width,
                initial_value,
                transitions,
            });
        }

        build_and_encode_bounded_lod_frame(
            &track_inputs,
            req.start_time_ps,
            req.end_time_ps,
            req.pixel_width,
        )
    }
}

fn index_scope_recursive(
    hierarchy: &Hierarchy,
    scope_ref: ScopeRef,
    parent_path: &str,
    scopes: &mut Vec<WaveScope>,
    scope_children: &mut HashMap<String, Vec<usize>>,
    signals: &mut Vec<WaveSignalMeta>,
    path_to_signal: &mut HashMap<String, (usize, VarRef, SignalRef)>,
) {
    let scope = &hierarchy[scope_ref];
    let name = scope.name(hierarchy).to_string();
    let full_path = if parent_path.is_empty() {
        name.clone()
    } else {
        format!("{parent_path}.{name}")
    };
    let child_scope_refs: Vec<ScopeRef> = scope.scopes(hierarchy).collect();
    let child_var_refs: Vec<VarRef> = scope.vars(hierarchy).collect();

    let scope_idx = scopes.len();
    scopes.push(WaveScope {
        name,
        full_path: full_path.clone(),
        kind: format!("{:?}", scope.scope_type()),
        children_count: child_scope_refs.len(),
        signal_count: child_var_refs.len(),
    });
    scope_children
        .entry(parent_path.to_string())
        .or_default()
        .push(scope_idx);

    for var_ref in child_var_refs {
        index_var(hierarchy, var_ref, &full_path, signals, path_to_signal);
    }
    for child in child_scope_refs {
        index_scope_recursive(
            hierarchy,
            child,
            &full_path,
            scopes,
            scope_children,
            signals,
            path_to_signal,
        );
    }
}

fn index_var(
    hierarchy: &Hierarchy,
    var_ref: VarRef,
    scope_path: &str,
    signals: &mut Vec<WaveSignalMeta>,
    path_to_signal: &mut HashMap<String, (usize, VarRef, SignalRef)>,
) {
    let var = &hierarchy[var_ref];
    let name = var.name(hierarchy).to_string();
    let full_path = if scope_path.is_empty() {
        name.clone()
    } else {
        format!("{scope_path}.{name}")
    };
    let sig_ref = var.signal_ref();
    let width = var.length().unwrap_or(1);
    let index_range = var.index().map(|idx| (idx.msb(), idx.lsb()));
    let handle_id = u32::try_from(signals.len() + 1).unwrap_or(u32::MAX);
    let sig_idx = signals.len();
    signals.push(WaveSignalMeta {
        handle_id,
        name,
        full_path: full_path.clone(),
        width,
        var_type: format!("{:?}", var.var_type()),
        index_range,
    });
    path_to_signal
        .entry(full_path)
        .or_insert((sig_idx, var_ref, sig_ref));
}

fn resolve_timescale(ts: Option<Timescale>) -> (String, u128) {
    let Some(t) = ts else {
        return ("1ps".to_string(), 1_000);
    };
    let factor = u128::from(t.factor.max(1));
    let (unit_str, unit_fs): (&str, u128) = match t.unit {
        TimescaleUnit::ZeptoSeconds | TimescaleUnit::AttoSeconds | TimescaleUnit::FemtoSeconds => {
            ("fs", 1)
        }
        TimescaleUnit::PicoSeconds | TimescaleUnit::Unknown => ("ps", 1_000),
        TimescaleUnit::NanoSeconds => ("ns", 1_000_000),
        TimescaleUnit::MicroSeconds => ("us", 1_000_000_000),
        TimescaleUnit::MilliSeconds => ("ms", 1_000_000_000_000),
        TimescaleUnit::Seconds => ("s", 1_000_000_000_000_000),
    };
    (
        format!("{}{unit_str}", t.factor),
        factor.saturating_mul(unit_fs),
    )
}

fn ps_to_fs(time_ps: u64) -> u128 {
    u128::from(time_ps).saturating_mul(1_000)
}

fn raw_to_fs(raw_tick: u64, timescale_fs: u128) -> u128 {
    u128::from(raw_tick).saturating_mul(timescale_fs)
}

fn raw_to_ps(raw_tick: u64, timescale_fs: u128) -> u64 {
    let ps = raw_to_fs(raw_tick, timescale_fs)
        .checked_div(1_000)
        .unwrap_or(0);
    u64::try_from(ps).unwrap_or(u64::MAX)
}
