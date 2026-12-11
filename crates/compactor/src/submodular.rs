use std::collections::HashSet;

use crate::extract::SemanticUnit;
use crate::graph::{GraphSignals, SparseNeighbor};

const SUBMODULAR_ALPHA: f64 = 0.25;
const SUBMODULAR_LAMBDA: f64 = 0.52;
const LENGTH_COST_EXPONENT: f64 = 0.7;
const DEDUP_JACCARD_THRESHOLD: f64 = 0.60;

fn token_jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (smaller, larger) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let mut inter = 0usize;
    for tok in smaller {
        if larger.contains(tok) {
            inter += 1;
        }
    }
    let union = a.len() + b.len() - inter;
    if union == 0 {
        0.0
    } else {
        inter as f64 / union as f64
    }
}

fn evaluate_objective(
    selected: &[usize],
    neighbors: &[Vec<SparseNeighbor>],
    scores: &[f64],
    community_of: &[usize],
    community_count: usize,
    saturation: &[f64],
) -> f64 {
    let n = neighbors.len();
    let mut cov = vec![0.0f64; n];
    let mut comm_reward = vec![0.0f64; community_count];
    let mut unary = 0.0f64;

    for &idx in selected {
        cov[idx] += 1.0;
        for nb in &neighbors[idx] {
            cov[nb.idx] += nb.weight;
        }
        comm_reward[community_of[idx]] += scores[idx];
        unary += scores[idx];
    }

    let l_val: f64 = (0..n).map(|i| cov[i].min(saturation[i])).sum();
    let r_val: f64 = comm_reward.iter().map(|&r| r.sqrt()).sum();
    l_val + SUBMODULAR_LAMBDA * r_val + 0.15 * unary
}

/// Lin & Bilmes (2011) budget-constrained monotone submodular maximization over a sparse
/// 3-way similarity graph with Louvain topic-community diversity, token-Jaccard near-duplicate
/// suppression, and 2-pass 1-for-1 local swap refinement to improve total F(S).
pub fn select_submodular_with_refinement(
    units: &[SemanticUnit],
    signals: &GraphSignals,
    char_budget: usize,
) -> Vec<usize> {
    let n = units.len();
    if n == 0 || char_budget == 0 {
        return Vec::new();
    }

    let saturation: Vec<f64> = signals
        .neighbors
        .iter()
        .map(|nbs| {
            let row_sum = 1.0 + nbs.iter().map(|nb| nb.weight).sum::<f64>();
            SUBMODULAR_ALPHA * row_sum
        })
        .collect();

    let costs: Vec<usize> = units.iter().map(|u| u.text.chars().count() + 12).collect();

    let mut selected = vec![false; n];
    let mut selected_list: Vec<usize> = Vec::new();
    let mut current_cov = vec![0.0f64; n];
    let mut comm_reward = vec![0.0f64; signals.community_count];
    let mut used_chars = 0usize;

    // Phase 1: Cost-scaled lazy-style greedy submodular selection.
    loop {
        let mut best_idx: Option<usize> = None;
        let mut best_ratio = -1.0f64;

        for k in 0..n {
            if selected[k] {
                continue;
            }
            let cost = costs[k];
            if !selected_list.is_empty() && used_chars + cost > char_budget {
                continue;
            }
            if selected_list.iter().any(|&s| {
                token_jaccard(&units[k].token_set, &units[s].token_set) >= DEDUP_JACCARD_THRESHOLD
            }) {
                continue;
            }

            let mut delta_l =
                (current_cov[k] + 1.0).min(saturation[k]) - current_cov[k].min(saturation[k]);
            for nb in &signals.neighbors[k] {
                let before = current_cov[nb.idx].min(saturation[nb.idx]);
                let after = (current_cov[nb.idx] + nb.weight).min(saturation[nb.idx]);
                delta_l += after - before;
            }

            let cid = signals.community_of[k];
            let rk = signals.scores[k];
            let delta_r = (comm_reward[cid] + rk).sqrt() - comm_reward[cid].sqrt();

            let marginal = delta_l + SUBMODULAR_LAMBDA * delta_r + 0.15 * rk;
            let ratio = marginal / (cost.max(16) as f64).powf(LENGTH_COST_EXPONENT);
            if ratio > best_ratio {
                best_ratio = ratio;
                best_idx = Some(k);
            }
        }

        let Some(pick) = best_idx else {
            break;
        };
        selected[pick] = true;
        selected_list.push(pick);
        used_chars += costs[pick];
        current_cov[pick] += 1.0;
        for nb in &signals.neighbors[pick] {
            current_cov[nb.idx] += nb.weight;
        }
        comm_reward[signals.community_of[pick]] += signals.scores[pick];
    }

    // Phase 2: 2-pass 1-for-1 local swap refinement over top unselected high-score candidates.
    if selected_list.len() >= 2 && n > selected_list.len() {
        let mut unselected: Vec<usize> = (0..n).filter(|&i| !selected[i]).collect();
        unselected.sort_by(|&a, &b| signals.scores[b].total_cmp(&signals.scores[a]));
        unselected.truncate(60);

        let mut current_obj = evaluate_objective(
            &selected_list,
            &signals.neighbors,
            &signals.scores,
            &signals.community_of,
            signals.community_count,
            &saturation,
        );

        for _pass in 0..2 {
            let mut improved = false;
            for pos in 0..selected_list.len() {
                let drop_idx = selected_list[pos];
                let base_chars = used_chars.saturating_sub(costs[drop_idx]);

                let mut best_cand: Option<(usize, f64)> = None;
                for &cand in &unselected {
                    if selected[cand] || base_chars + costs[cand] > char_budget {
                        continue;
                    }
                    let dup = selected_list.iter().enumerate().any(|(p, &s)| {
                        p != pos
                            && token_jaccard(&units[cand].token_set, &units[s].token_set)
                                >= DEDUP_JACCARD_THRESHOLD
                    });
                    if dup {
                        continue;
                    }
                    selected_list[pos] = cand;
                    let cand_obj = evaluate_objective(
                        &selected_list,
                        &signals.neighbors,
                        &signals.scores,
                        &signals.community_of,
                        signals.community_count,
                        &saturation,
                    );
                    selected_list[pos] = drop_idx;
                    if cand_obj > current_obj + 1e-4
                        && best_cand.is_none_or(|(_, prev)| cand_obj > prev)
                    {
                        best_cand = Some((cand, cand_obj));
                    }
                }

                if let Some((cand, new_obj)) = best_cand {
                    selected[drop_idx] = false;
                    selected[cand] = true;
                    selected_list[pos] = cand;
                    used_chars = base_chars + costs[cand];
                    current_obj = new_obj;
                    improved = true;
                }
            }
            if !improved {
                break;
            }
        }
    }

    selected_list.sort_unstable();
    selected_list
}
