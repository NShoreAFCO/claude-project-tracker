/** The statuses that start a work package besides done: the gate lock tests run once with each. */
export const STARTS: Array<[string, { status: "doing" | "review"; review_check_md?: string }]> = [
  ["doing", { status: "doing" }],
  ["review", { status: "review", review_check_md: "Open the page and compare it with the plan." }],
];
