use std::collections::HashMap;

use petgraph::algo::page_rank;
use petgraph::graph::{NodeIndex, UnGraph};

use crate::extract::SemanticUnit;

const KNN_TOP_K: usize = 32;
const SIMILARITY_EDGE_THRESHOLD: f64 = 0.07;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const BM25_DELTA: f64 = 0.5;

#[derive(Debug, Clone, Copy)]
pub struct SparseNeighbor {
    pub idx: usize,
    pub weight: f64,
}

pub struct GraphSignals {
    pub neighbors: Vec<Vec<SparseNeighbor>>,
    pub scores: Vec<f64>,
    pub community_of: Vec<usize>,
    pub community_count: usize,
}

/// Computes a 3-way fused sparse similarity graph over all candidate units:
///   1. BM25+ inverted-index lexical similarity (0.50)
///   2. Character n-gram TF-IDF cosine similarity for fuzzy CJK/code variants (0.25)
///   3. IDF-weighted code-entity co-occurrence similarity linking cross-turn causal chains (0.25)
///
/// Then runs `petgraph::algo::page_rank` and deterministic weighted Louvain modularity
/// optimization to produce topic communities and centrality-weighted scores.
pub fn compute_graph_signals(units: &[SemanticUnit]) -> GraphSignals {
    let n = units.len();
    if n == 0 {
        return GraphSignals {
            neighbors: Vec::new(),
            scores: Vec::new(),
            community_of: Vec::new(),
            community_count: 0,
        };
    }
    if n == 1 {
        return GraphSignals {
            neighbors: vec![Vec::new()],
            scores: vec![units[0].domain_prior],
            community_of: vec![0],
            community_count: 1,
        };
    }

    // 1. Build inverted indices for BM25+ tokens, character n-grams, and code entities.
    let mut tok_postings: HashMap<&str, Vec<(usize, u32)>> = HashMap::new();
    let mut ngram_postings: HashMap<&str, Vec<(usize, u32)>> = HashMap::new();
    let mut entity_postings: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut doc_lens = vec![0usize; n];
    let mut ngram_norms = vec![0.0f64; n];

    for (i, u) in units.iter().enumerate() {
        doc_lens[i] = u.tokens.len().max(1);
        let mut tf_tok: HashMap<&str, u32> = HashMap::new();
        for t in &u.tokens {
            *tf_tok.entry(t.as_str()).or_insert(0) += 1;
        }
        for (t, c) in tf_tok {
            tok_postings.entry(t).or_default().push((i, c));
        }

        let mut tf_ng: HashMap<&str, u32> = HashMap::new();
        for g in &u.char_ngrams {
            *tf_ng.entry(g.as_str()).or_insert(0) += 1;
        }
        for (g, c) in tf_ng {
            ngram_postings.entry(g).or_default().push((i, c));
        }

        for ent in &u.entities {
            entity_postings.entry(ent.as_str()).or_default().push(i);
        }
    }

    let nf = n as f64;
    let avg_dl = doc_lens.iter().sum::<usize>() as f64 / nf;

    let mut tok_idf: HashMap<&str, f64> = HashMap::with_capacity(tok_postings.len());
    for (&term, list) in &tok_postings {
        let df = list.len() as f64;
        tok_idf.insert(term, ((nf - df + 0.5) / (df + 0.5) + 1.0).ln());
    }

    let mut ng_idf: HashMap<&str, f64> = HashMap::with_capacity(ngram_postings.len());
    for (&ng, list) in &ngram_postings {
        let df = list.len() as f64;
        let idf = ((nf + 1.0) / (df + 1.0)).ln() + 1.0;
        ng_idf.insert(ng, idf);
        for &(doc_id, tf) in list {
            let w = (1.0 + (tf as f64).ln()) * idf;
            ngram_norms[doc_id] += w * w;
        }
    }
    for norm in &mut ngram_norms {
        *norm = norm.sqrt();
    }

    let mut ent_idf: HashMap<&str, f64> = HashMap::with_capacity(entity_postings.len());
    let mut ent_doc_weight = vec![0.0f64; n];
    for (&ent, list) in &entity_postings {
        let df = list.len() as f64;
        let idf = ((nf + 1.0) / (df + 1.0)).ln() + 1.0;
        ent_idf.insert(ent, idf);
        for &doc_id in list {
            ent_doc_weight[doc_id] += idf;
        }
    }

    // 2. For each unit i, accumulate 3-way candidate scores via inverted indices and keep Top-K.
    let mut directed: Vec<HashMap<usize, f64>> = vec![HashMap::new(); n];
    let mut bm25_acc = vec![0.0f64; n];
    let mut ng_acc = vec![0.0f64; n];
    let mut ent_acc = vec![0.0f64; n];
    let mut touched_bm25 = Vec::new();
    let mut touched_ng = Vec::new();
    let mut touched_ent = Vec::new();

    for i in 0..n {
        let u = &units[i];
        // Track unique query terms to avoid over-counting repeated tokens inside query.
        let mut seen_q_tok: HashMap<&str, ()> = HashMap::new();
        for tok in u.tokens.iter().take(48) {
            if seen_q_tok.insert(tok.as_str(), ()).is_some() {
                continue;
            }
            let Some(&idf) = tok_idf.get(tok.as_str()) else {
                continue;
            };
            if let Some(postings) = tok_postings.get(tok.as_str()) {
                for &(j, tf) in postings {
                    if j == i {
                        continue;
                    }
                    let tff = tf as f64;
                    let denom =
                        tff + BM25_K1 * (1.0 - BM25_B + BM25_B * (doc_lens[j] as f64 / avg_dl));
                    let contribution = idf * ((tff * (BM25_K1 + 1.0)) / denom + BM25_DELTA);
                    if bm25_acc[j] == 0.0 {
                        touched_bm25.push(j);
                    }
                    bm25_acc[j] += contribution;
                }
            }
        }

        // Character n-gram cosine similarity.
        if ngram_norms[i] > 0.0 {
            let mut q_ng_tf: HashMap<&str, u32> = HashMap::new();
            for g in u.char_ngrams.iter().take(64) {
                *q_ng_tf.entry(g.as_str()).or_insert(0) += 1;
            }
            for (g, qtf) in q_ng_tf {
                let Some(&idf) = ng_idf.get(g) else {
                    continue;
                };
                let qw = (1.0 + (qtf as f64).ln()) * idf;
                if let Some(postings) = ngram_postings.get(g) {
                    for &(j, dtf) in postings {
                        if j == i || ngram_norms[j] == 0.0 {
                            continue;
                        }
                        let dw = (1.0 + (dtf as f64).ln()) * idf;
                        if ng_acc[j] == 0.0 {
                            touched_ng.push(j);
                        }
                        ng_acc[j] += qw * dw;
                    }
                }
            }
        }

        // Entity co-occurrence IDF-weighted overlap.
        if ent_doc_weight[i] > 0.0 {
            for ent in &u.entities {
                let Some(&idf) = ent_idf.get(ent.as_str()) else {
                    continue;
                };
                if let Some(postings) = entity_postings.get(ent.as_str()) {
                    for &j in postings {
                        if j == i {
                            continue;
                        }
                        if ent_acc[j] == 0.0 {
                            touched_ent.push(j);
                        }
                        ent_acc[j] += idf;
                    }
                }
            }
        }

        // Normalize BM25+ against self-max (or best neighbor) with smoothing so 1-hit pairs do not inflate to 1.0.
        let mut max_bm25 = 0.0f64;
        for &j in &touched_bm25 {
            if bm25_acc[j] > max_bm25 {
                max_bm25 = bm25_acc[j];
            }
        }
        let bm25_denom = max_bm25.max(4.0);

        let mut candidates: HashMap<usize, f64> = HashMap::new();
        for &j in &touched_bm25 {
            let s = (bm25_acc[j] / bm25_denom).min(1.0);
            *candidates.entry(j).or_insert(0.0) += 0.50 * s;
            bm25_acc[j] = 0.0;
        }
        touched_bm25.clear();

        for &j in &touched_ng {
            let cos = (ng_acc[j] / (ngram_norms[i] * ngram_norms[j])).min(1.0);
            *candidates.entry(j).or_insert(0.0) += 0.25 * cos;
            ng_acc[j] = 0.0;
        }
        touched_ng.clear();

        for &j in &touched_ent {
            let denom = (ent_doc_weight[i] + ent_doc_weight[j] - ent_acc[j]).max(1e-9);
            let jaccard = (ent_acc[j] / denom).min(1.0);
            *candidates.entry(j).or_insert(0.0) += 0.25 * jaccard;
            ent_acc[j] = 0.0;
        }
        touched_ent.clear();

        let mut ranked: Vec<(usize, f64)> = candidates
            .into_iter()
            .filter(|&(_, s)| s >= SIMILARITY_EDGE_THRESHOLD)
            .collect();
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(KNN_TOP_K);
        for (j, s) in ranked {
            directed[i].insert(j, s);
        }
    }

    // 3. Symmetrize into sparse adjacency lists and build `petgraph::UnGraph`.
    let mut neighbors: Vec<Vec<SparseNeighbor>> = vec![Vec::new(); n];
    let mut graph: UnGraph<usize, f64> = UnGraph::with_capacity(n, n * 8);
    let node_ids: Vec<NodeIndex> = (0..n).map(|i| graph.add_node(i)).collect();
    let mut edge_count = 0usize;

    for i in 0..n {
        for (&j, &s_ij) in &directed[i] {
            if j <= i && directed[j].contains_key(&i) {
                continue;
            }
            let s_ji = directed[j].get(&i).copied().unwrap_or(0.0);
            let sym = 0.5 * (s_ij + s_ji);
            if sym < SIMILARITY_EDGE_THRESHOLD {
                continue;
            }
            neighbors[i].push(SparseNeighbor {
                idx: j,
                weight: sym,
            });
            neighbors[j].push(SparseNeighbor {
                idx: i,
                weight: sym,
            });
            graph.add_edge(node_ids[i], node_ids[j], sym);
            edge_count += 1;
        }
    }

    // 4. Compute PageRank centrality via `petgraph::algo::page_rank` + weighted degree blend.
    let pr_vals: Vec<f64> = if edge_count > 0 {
        page_rank(&graph, 0.85_f64, 30)
    } else {
        vec![1.0 / nf; n]
    };
    let max_pr = pr_vals.iter().copied().fold(0.0f64, f64::max);

    let wdeg: Vec<f64> = neighbors
        .iter()
        .map(|nbs| nbs.iter().map(|nb| nb.weight).sum::<f64>())
        .collect();
    let max_wdeg = wdeg.iter().copied().fold(0.0f64, f64::max);

    let mut scores = vec![0.0f64; n];
    for i in 0..n {
        let norm_pr = if max_pr > 0.0 {
            pr_vals[i] / max_pr
        } else {
            0.5
        };
        let norm_wd = if max_wdeg > 0.0 {
            wdeg[i] / max_wdeg
        } else {
            0.5
        };
        let centrality = 0.65 * norm_pr + 0.35 * norm_wd;
        scores[i] = (0.42 + 0.58 * centrality) * units[i].domain_prior;
    }

    // 5. Deterministic weighted Louvain modularity optimization for topic communities.
    let (community_of, community_count) = run_weighted_louvain(&neighbors);

    GraphSignals {
        neighbors,
        scores,
        community_of,
        community_count,
    }
}

/// Deterministic weighted Louvain local-moving modularity optimization.
/// Isolated nodes (degree 0) are grouped into up to 3 temporal fallback buckets so
/// singleton noise cannot dilute topic-community diversity rewards.
fn run_weighted_louvain(neighbors: &[Vec<SparseNeighbor>]) -> (Vec<usize>, usize) {
    let n = neighbors.len();
    let mut k_i = vec![0.0f64; n];
    let mut two_m = 0.0f64;
    for (i, nbs) in neighbors.iter().enumerate() {
        let sum: f64 = nbs.iter().map(|nb| nb.weight).sum();
        k_i[i] = sum;
        two_m += sum;
    }

    let mut comm: Vec<usize> = (0..n).collect();
    if two_m > 0.0 {
        let mut tot_weight = k_i.clone();
        let mut comm_weights: HashMap<usize, f64> = HashMap::new();

        for _pass in 0..12 {
            let mut moved = false;
            for i in 0..n {
                if neighbors[i].is_empty() {
                    continue;
                }
                let orig_c = comm[i];
                let ki = k_i[i];
                tot_weight[orig_c] -= ki;

                comm_weights.clear();
                for nb in &neighbors[i] {
                    *comm_weights.entry(comm[nb.idx]).or_insert(0.0) += nb.weight;
                }

                let mut best_c = orig_c;
                let mut best_gain = 0.0f64;
                let k_i_in_orig = comm_weights.get(&orig_c).copied().unwrap_or(0.0);
                let remove_cost = k_i_in_orig - (tot_weight[orig_c] * ki) / two_m;

                for (&cand_c, &k_i_in_cand) in &comm_weights {
                    let add_gain = k_i_in_cand - (tot_weight[cand_c] * ki) / two_m;
                    let delta = add_gain - remove_cost;
                    if delta > best_gain + 1e-9
                        || (delta > 1e-9 && (delta - best_gain).abs() <= 1e-9 && cand_c < best_c)
                    {
                        best_gain = delta;
                        best_c = cand_c;
                    }
                }

                comm[i] = best_c;
                tot_weight[best_c] += ki;
                if best_c != orig_c {
                    moved = true;
                }
            }
            if !moved {
                break;
            }
        }
    }

    // Compact community IDs; place isolated nodes into 3 temporal buckets.
    let mut compact: HashMap<usize, usize> = HashMap::new();
    let mut next_id = 0usize;
    let temporal_base = n + 10;
    let temporal_buckets = n.clamp(1, 3);
    let mut out = vec![0usize; n];
    for i in 0..n {
        let key = if neighbors[i].is_empty() {
            temporal_base + ((i * temporal_buckets) / n).min(temporal_buckets - 1)
        } else {
            comm[i]
        };
        let cid = *compact.entry(key).or_insert_with(|| {
            let id = next_id;
            next_id += 1;
            id
        });
        out[i] = cid;
    }

    (out, next_id.max(1))
}
