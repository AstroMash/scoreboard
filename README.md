# Scoreboard

Once a day this counts how the things I've published are doing, and checks that they still work.

- **Counts** npm downloads, RubyGems downloads, Greasy Fork installs and GitHub stars. A new package shows up without any setup.
- **Checks** that each site in `config.json` opens, and looks for bug reports nobody has answered.
- **Tells me** by opening an issue here. The issue closes itself once the problem is gone.

The results are in [`data/latest.json`](data/latest.json). Download counts include automated systems as well as people.

It runs on GitHub Actions with no dependencies. To run it by hand, use `node collect.mjs`. The tests are `node --test`.
