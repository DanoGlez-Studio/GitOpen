//! Lane layout for the commit graph.
//!
//! Commits arrive in topological order (children before parents). Each lane
//! holds the id of the commit it is waiting for. For every row we emit the
//! commit's column plus the line segments that cross that row, so the
//! frontend only has to draw them.

use git2::Oid;
use serde::{Serialize, Serializer};

/// Vertical anchor inside a row: 0 = top edge, 1 = middle (the dot), 2 = bottom edge.
#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub from_col: usize,
    pub from_y: u8,
    pub to_col: usize,
    pub to_y: u8,
    pub color: usize,
}

/// As a list, without names: there are thousands of them in a long history, and
/// the names alone were most of what the interface had to read.
impl Serialize for Segment {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        (self.from_col, self.from_y, self.to_col, self.to_y, self.color).serialize(s)
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct GraphRow {
    pub column: usize,
    pub color: usize,
    pub segments: Vec<Segment>,
}

#[derive(Clone, Copy)]
struct Lane {
    waiting_for: Oid,
    color: usize,
}

#[derive(Default)]
pub struct GraphBuilder {
    lanes: Vec<Option<Lane>>,
    next_color: usize,
}

impl GraphBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    fn new_color(&mut self) -> usize {
        let c = self.next_color;
        self.next_color += 1;
        c
    }

    fn free_slot(&mut self) -> usize {
        match self.lanes.iter().position(|l| l.is_none()) {
            Some(i) => i,
            None => {
                self.lanes.push(None);
                self.lanes.len() - 1
            }
        }
    }

    /// Lay out one commit. `parents` must be in git order (first parent first).
    pub fn push(&mut self, id: Oid, parents: &[Oid]) -> GraphRow {
        let mut segments = Vec::new();

        // Every lane that was waiting for this commit converges on it.
        let incoming: Vec<usize> = self
            .lanes
            .iter()
            .enumerate()
            .filter_map(|(i, l)| match l {
                Some(l) if l.waiting_for == id => Some(i),
                _ => None,
            })
            .collect();

        let (column, color) = match incoming.first() {
            Some(&c) => (c, self.lanes[c].unwrap().color),
            None => {
                let c = self.free_slot();
                (c, self.new_color())
            }
        };

        for &i in &incoming {
            let lane_color = self.lanes[i].unwrap().color;
            segments.push(Segment { from_col: i, from_y: 0, to_col: column, to_y: 1, color: lane_color });
            self.lanes[i] = None;
        }

        // Lanes that just pass through this row.
        for (i, l) in self.lanes.iter().enumerate() {
            if let Some(l) = l {
                segments.push(Segment { from_col: i, from_y: 0, to_col: i, to_y: 2, color: l.color });
            }
        }

        // Route the parents.
        for (n, &parent) in parents.iter().enumerate() {
            let existing = self
                .lanes
                .iter()
                .position(|l| matches!(l, Some(l) if l.waiting_for == parent));

            match existing {
                // A side parent that another lane already leads to: join that lane.
                Some(target) if n > 0 => {
                    let lane_color = self.lanes[target].unwrap().color;
                    segments.push(Segment { from_col: column, from_y: 1, to_col: target, to_y: 2, color: lane_color });
                }
                // The first parent keeps this commit's lane, so a branch line runs
                // on its own until it reaches the commit it forked from.
                _ => {
                    let (target, lane_color) = if n == 0 {
                        (column, color)
                    } else {
                        let slot = self.free_slot();
                        (slot, self.new_color())
                    };
                    self.lanes[target] = Some(Lane { waiting_for: parent, color: lane_color });
                    segments.push(Segment { from_col: column, from_y: 1, to_col: target, to_y: 2, color: lane_color });
                }
            }
        }

        while matches!(self.lanes.last(), Some(None)) {
            self.lanes.pop();
        }

        GraphRow { column, color, segments }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oid(n: u8) -> Oid {
        Oid::from_bytes(&[n; 20]).unwrap()
    }

    #[test]
    fn linear_history_stays_in_one_column() {
        let mut g = GraphBuilder::new();
        let rows = [
            g.push(oid(3), &[oid(2)]),
            g.push(oid(2), &[oid(1)]),
            g.push(oid(1), &[]),
        ];
        assert!(rows.iter().all(|r| r.column == 0));
        assert!(rows[2].segments.iter().all(|s| s.to_y == 1));
    }

    #[test]
    fn merge_opens_and_closes_a_second_lane() {
        // 4 = merge(3, 2); 3 -> 1; 2 -> 1
        let mut g = GraphBuilder::new();
        let merge = g.push(oid(4), &[oid(3), oid(2)]);
        assert_eq!(merge.column, 0);
        assert!(merge.segments.iter().any(|s| s.to_col == 1 && s.to_y == 2));

        let main = g.push(oid(3), &[oid(1)]);
        assert_eq!(main.column, 0);

        let side = g.push(oid(2), &[oid(1)]);
        assert_eq!(side.column, 1);
        let root = g.push(oid(1), &[]);
        assert_eq!(root.column, 0);
        // Both lanes converge on the root.
        assert!(root.segments.iter().any(|s| s.from_col == 1 && s.to_col == 0 && s.to_y == 1));
    }

    #[test]
    fn two_branch_tips_get_separate_columns() {
        let mut g = GraphBuilder::new();
        let a = g.push(oid(5), &[oid(1)]);
        let b = g.push(oid(6), &[oid(1)]);
        assert_eq!(a.column, 0);
        assert_eq!(b.column, 1);
        assert_ne!(a.color, b.color);
    }
}
