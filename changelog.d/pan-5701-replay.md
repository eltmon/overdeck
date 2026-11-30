#### Fixed

- **Repeated webhook deliveries run once:** a signed GitHub or Stripe event that a trigger already delivered in the last 7 days, or that the GitHub webhook route already handled in the last 25 hours, is now answered as a success and ignored. The webhook route also ignores GitHub events whose own timestamps are more than a day old. A delivery that failed can still be redelivered. ([#5701](https://github.com/eltmon/overdeck/issues/5701))
