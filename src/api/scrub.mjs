// Public: takes secrets and personal data out of recorded answers before they are kept (spec 23).
export { scrubRoute, scrubRoutes, scrubPlan, leaksIn, emptyReceipt, receiptText } from '../fault/scrub.mjs';
