# PAM Nephele Authenticator

A Nephele authenticator that uses PAM (system users) as its authentication backend.

# Installation

## Using PAM Node.js Module

Follow these steps to install PAM development libraries for your OS:

```sh
# Centos and RHEL:
sudo yum install pam-devel

# Debian/Ubuntu:
sudo apt install libpam0g-dev

# Fedora:
sudo dnf install pam-devel

# Arch and macOS: already installed
```

Then install authenticate-pam and this module.

```sh
npm i -s authenticate-pam @nephele/authenticator-pam
```

(Source: https://www.npmjs.com/package/authenticate-pam#Install)

## Using pamtester

If you cannot install or build the Node.js PAM module, you can use the pamtester utility instead.

```sh
# Centos and RHEL:
sudo yum install pamtester

# Debian/Ubuntu:
sudo apt install pamtester

# Fedora:
sudo dnf install pamtester

# Arch:
# install pamtester from the AUR
```

Create a PAM service for Nephele:

```sh
sh -c 'cat <<EOF | sudo tee /etc/pam.d/nephele >/dev/null
auth    required    pam_unix.so
account required    pam_unix.so
EOF'
```

Then install this module.

```sh
npm i -s @nephele/authenticator-pam
```

# Usage

The default export is the authenticator, and it's also a named export "Authenticator". Instantiate this class, providing an options object if needed, and give that to Nephele as the authenticator.

```js
import express from 'express';
import nepheleServer from 'nephele';
import ExampleAdapter from '@nephele/adapter-example';
import PamAuthenticator from '@nephele/authenticator-pam';

const app = express();
const port = 8080;

app.use(
  '/',
  nepheleServer({
    adapter: new ExampleAdapter(),
    authenticator: new PamAuthenticator({
      realm: 'My WebDAV Server',
    }),
  }),
);

app.listen(port, (err) => {
  if (err) {
    console.error(err);
    return;
  }
  console.log(`Nephele WebDAV server listening on port ${port}`);
});
```

# Requirements

Read the details on https://www.npmjs.com/package/authenticate-pam, which is used for the actual PAM authentication.

# Options / Defaults

- `realm` = `'Nephele WebDAV Service'`: The realm is the name reported by the server when the user is prompted to authenticate.
- `unauthorizedAccess` = `false`: Allow the user to proceed, even if they are not authenticated.
- `allowedUIDs` = `'500-59999'`: Comma separated UID ranges that are allowed to log in.

## realm

It should be HTTP header safe (shouldn't include double quotes or semicolon).

## unauthorizedAccess

The authenticator will advertise that authentication is available, but the user will have access to the server without providing authentication.

In the unauthorized state, the `user` presented to the Nephele adapter will have the username "nobody".

WARNING: It is very dangerous to allow unauthorized access if write actions are allowed!

## allowedUIDs

You can set, for example, "0,1000-1999" to allow the first 1000 normal users and root to log in.

Root is always UID 0. On most systems, daemon users are assigned UIDs in the range 2-999, normal users are assigned UIDs in the range 1000-65533, and the "nobody" user is assigned UID 65534. On some systems (including macOS), normal users are assigned IDs starting at 500, which is why the default includes this range.

# Human Authorship

This project adheres to the [SciActive Human Contribution Policy 2-NE](https://sciactive.com/human-contribution-policy/version-2-ne/).

[![Seal of Human Authorship](https://sciactive.com/wp-content/uploads/2026/03/Seal-of-Human-Authorship-300.png)](https://sciactive.com/human-contribution-policy/)

# License

Copyright 2022-2026 SciActive Inc

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
