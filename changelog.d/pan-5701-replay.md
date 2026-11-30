#### Fixed

- **Repeated webhook deliveries run once:** a signed GitHub or Stripe event that a trigger or the GitHub webhook route already accepted in the last 7 days is now answered as a success and ignored, so a repeated delivery no longer messages or starts a conversation again. A delivery that failed can still be redelivered. ([#5701](https://github.com/eltmon/overdeck/issues/5701))
