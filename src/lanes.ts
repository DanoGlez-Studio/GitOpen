/** Colors of the graph lanes. The values live in App.css, so they follow the theme. */
const LANE_COUNT = 8;

/** The lane color of a commit or branch; neutral when its lane is unknown. */
export const laneColor = (n: number | null | undefined) => (n == null ? "var(--line2)" : `var(--lane-${n % LANE_COUNT})`);

/** Text that can be read on top of that lane color. */
export const laneText = (n: number) => `var(--lane-tx-${n % LANE_COUNT})`;
