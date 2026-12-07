#### Fixed

- **Request path handling:** a linked-conversation request whose path the dashboard cannot parse is now refused cleanly instead of being passed on, and the planning, confirmation and health-ping routes take the id from the matched route. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
