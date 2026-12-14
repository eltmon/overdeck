import { describe, expect, it } from "vitest"

import {
  DELIVERY_WINDOW_DAYS,
  deliveryMetricsPath,
  reviewActivityPath,
  type DeliveryAttempt,
} from "../index"

// PAN-6519: delivery metrics route paths and the attempt shape exported from the package index.
describe("delivery metrics contract", () => {
  it("encodes the project key in the metrics path", () => {
    expect(deliveryMetricsPath("a b")).toBe("/api/projects/a%20b/delivery-metrics")
  })

  it("builds the review activity path under the metrics path", () => {
    expect(reviewActivityPath("x")).toBe("/api/projects/x/delivery-metrics/review-activity")
  })

  it("offers the 7, 30 and 90 day windows", () => {
    expect(DELIVERY_WINDOW_DAYS).toEqual([7, 30, 90])
  })

  it("types unknown measures as null", () => {
    const attempt: DeliveryAttempt = {
      issueId: "PAN-1",
      projectKey: "overdeck",
      workflow: "unpinned",
      environment: null,
      requestedAt: null,
      firstActivityAt: 1,
      lastActivityAt: 2,
      mergedAt: null,
      outcome: "in-flight",
      firstVerdict: null,
      reviewRuns: 0,
      interventions: null,
      reviewMinutes: null,
      reopensAfterMerge: null,
      regressions: null,
      rollbacks: null,
      cost: { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 },
    }
    expect(attempt.reviewMinutes).toBeNull()
  })
})
