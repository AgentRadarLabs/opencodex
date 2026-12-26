#cloud-config
# Filled in by burst-boxes.sh: @REG_TOKEN@ @SERVER_NAME@ @REPO@ @RUNNER_VERSION@ @RUNNER_SHA256@ @RUNNER_LABELS@.
# Job user `runner`: no root rights, no container group. The registration token could register a rogue runner with our labels
# and take fork-release's job and secrets, so: the metadata service (it serves this user_data) is blocked for the
# job user before the runner starts, no shell tracing, and the token is shredded before the runner service starts.
package_update: true
packages: [iptables, git, jq, unzip, curl, ca-certificates, build-essential]
users:
  - name: runner
    shell: /bin/bash
    lock_passwd: true
write_files:
  - path: /etc/systemd/system/burst-metadata-block.service
    permissions: '0644'
    content: |
      [Unit]
      Description=Block the metadata service for the job user
      Before=burst-runner.service
      [Service]
      Type=oneshot
      RemainAfterExit=yes
      ExecStart=/bin/sh -c 'iptables -C OUTPUT -d 169.254.169.254 -m owner --uid-owner runner -j REJECT 2>/dev/null || iptables -A OUTPUT -d 169.254.169.254 -m owner --uid-owner runner -j REJECT'
      [Install]
      WantedBy=multi-user.target
  - path: /etc/systemd/system/burst-runner.service
    permissions: '0644'
    content: |
      [Unit]
      Description=GitHub Actions runner @SERVER_NAME@
      After=network-online.target burst-metadata-block.service
      Wants=network-online.target
      Requires=burst-metadata-block.service
      [Service]
      User=runner
      WorkingDirectory=/home/runner/actions-runner
      ExecStart=/home/runner/actions-runner/run.sh
      Restart=always
      RestartSec=5
      KillMode=process
      TimeoutStopSec=5min
      NoNewPrivileges=true
      Environment=GIT_TERMINAL_PROMPT=0
      [Install]
      WantedBy=multi-user.target
  - path: /root/.burst-box.env
    permissions: '0600'
    content: |
      REG_TOKEN=@REG_TOKEN@
      BOX_NAME=@SERVER_NAME@
      REPO=@REPO@
      RUNNER_VERSION=@RUNNER_VERSION@
      RUNNER_SHA256=@RUNNER_SHA256@
      RUNNER_LABELS=@RUNNER_LABELS@
  - path: /usr/local/sbin/burst-box-setup.sh
    permissions: '0700'
    content: |
      #!/bin/bash
      set -euo pipefail
      umask 022
      . /root/.burst-box.env
      shred_token() {
        shred -u /root/.burst-box.env 2>/dev/null || rm -f /root/.burst-box.env
        find /var/lib/cloud -type f \( -name 'user-data.txt*' -o -name cloud-config.txt -o -name obj.pkl \) -exec shred -u {} + 2>/dev/null || true
        shred -u /run/cloud-init/instance-data-sensitive.json 2>/dev/null || true
      }
      trap shred_token EXIT
      command -v iptables >/dev/null || { echo "iptables is missing" >&2; exit 1; }
      id -u runner >/dev/null
      # 1. metadata block first; prove it works before anything else
      systemctl daemon-reload
      systemctl start burst-metadata-block.service
      if runuser -u runner -- curl -sS -m 4 -o /dev/null http://169.254.169.254/hetzner/v1/metadata 2>/dev/null; then
        echo "metadata service still reachable for runner" >&2; exit 1
      fi
      # 2. runner, pinned version and sha256
      dir=/home/runner/actions-runner
      install -d -o runner -g runner "$dir"
      tmp=$(mktemp -d)
      f="actions-runner-linux-arm64-${RUNNER_VERSION}.tar.gz"
      curl -fsSL --retry 8 --retry-all-errors --retry-delay 10 -o "$tmp/$f" "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/$f"
      echo "${RUNNER_SHA256}  $tmp/$f" | sha256sum -c - >/dev/null
      tar xzf "$tmp/$f" -C "$dir"
      chown -R runner:runner "$dir"
      rm -rf "$tmp"
      "$dir/bin/installdependencies.sh" >/dev/null
      # 3. register; the token goes in through the environment, not argv. Not ephemeral: the box serves jobs until it is deleted.
      runuser -u runner -- env ACTIONS_RUNNER_INPUT_TOKEN="$REG_TOKEN" bash -c \
        'cd "$1" && ./config.sh --unattended --replace --url "https://github.com/$2" --name "$3" --labels "$4" --work _work' _ "$dir" "$REPO" "$BOX_NAME" "$RUNNER_LABELS" >/dev/null
      # 4. token gone, then the runner starts without it
      unset REG_TOKEN
      shred_token
      systemctl enable --now burst-runner.service
runcmd:
  - [/usr/local/sbin/burst-box-setup.sh]
