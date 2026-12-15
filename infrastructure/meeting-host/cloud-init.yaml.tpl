#cloud-config
# Prepares the DigitalOcean meeting host the way infrastructure/nightly/host-cloud-init.yaml prepares the EC2 node:
# a lingering `chalk` user with rootless Podman, the AWS CLI and the SSM Agent, so the same SSM document and host
# controller deploy it. Two things differ because the host is outside AWS. The SSM Agent is registered by hand as a
# hybrid managed node (the activation code is a secret, so it is never in user data), and the API's role credentials
# come from IAM Roles Anywhere through chalk-aws-credentials. This file contains no secrets.
package_update: true
packages:
  - podman
  - uidmap
  - slirp4netns
  - fuse-overlayfs
  - dbus-user-session
  - jq
  - curl
  - tar
  - ca-certificates
  - openssl
  - unzip
  - ufw
users:
  - default
  - name: chalk
    homedir: /home/chalk
    shell: /bin/bash
    lock_passwd: true
    sudo: []
write_files:
  - path: /etc/ssh/sshd_config.d/90-chalk-meeting.conf
    content: |
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      PermitRootLogin prohibit-password
  - path: /usr/local/sbin/chalk-aws-credentials
    permissions: "0755"
    content: |
${credentials_script}
  - path: /etc/systemd/system/chalk-aws-credentials.service
    content: |
${credentials_service}
  - path: /etc/systemd/system/chalk-aws-credentials.timer
    content: |
${credentials_timer}
  - path: /usr/local/sbin/chalk-meeting-bootstrap
    permissions: "0755"
    content: |
      #!/usr/bin/env bash
      set -euo pipefail
      test "$(uname -m)" = x86_64
      test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
      # useradd may have allocated these already; never append overlapping ranges.
      grep -q '^chalk:' /etc/subuid || usermod --add-subuids 100000-165535 chalk
      grep -q '^chalk:' /etc/subgid || usermod --add-subgids 100000-165535 chalk
      test -x /usr/lib/systemd/system-generators/podman-system-generator
      work=$(mktemp -d)
      trap 'find "$work" -depth -delete' EXIT
      curl --fail --silent --show-error --location https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o "$work/aws.zip"
      unzip -q "$work/aws.zip" -d "$work"
      "$work/aws/install" --update
      # Installed but left stopped: `amazon-ssm-agent -register` with a one-time hybrid activation starts it.
      curl --fail --silent --show-error --location https://s3.ap-southeast-1.amazonaws.com/amazon-ssm-ap-southeast-1/latest/debian_amd64/amazon-ssm-agent.deb -o "$work/ssm.deb"
      dpkg -i "$work/ssm.deb"
      systemctl disable --now amazon-ssm-agent
      # The Roles Anywhere signing helper, pinned by version and checksum.
      curl --fail --silent --show-error --location https://rolesanywhere.amazonaws.com/releases/${signing_helper_version}/X86_64/Linux/Amzn2023/aws_signing_helper -o "$work/aws_signing_helper"
      echo "${signing_helper_sha256}  $work/aws_signing_helper" | sha256sum --check --quiet
      install -m 0755 "$work/aws_signing_helper" /usr/local/bin/aws_signing_helper
      install -d -m 0700 /etc/chalk/aws-identity
      systemctl daemon-reload
      systemctl enable chalk-aws-credentials.service
      systemctl enable --now chalk-aws-credentials.timer
      # Create user service paths as their owner before the first deployment.
      runuser -u chalk -- sh -c 'umask 077; mkdir -p -m 0700 /home/chalk/.config/containers/systemd /home/chalk/.config/systemd/user'
      loginctl enable-linger chalk
      user_id=$(id -u chalk)
      systemctl start "user@$user_id.service"
      test -S "/run/user/$user_id/bus"
      runuser -u chalk -- env XDG_RUNTIME_DIR="/run/user/$user_id" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$user_id/bus" podman run --rm docker.io/library/alpine:3.22 true
      # Deployment installs restore/watchdog units and fetches only production SSM inputs.
      touch /var/lib/chalk-meeting-bootstrapped
runcmd:
  - systemctl reload ssh
  - ufw default deny incoming
  - ufw default allow outgoing
  # Recording mTLS control and the peer-authenticated issuer, as on the EC2 node's security group.
  - ufw allow ${recording_ports}/tcp
${ssh_rules}
  - ufw --force enable
  - [bash, /usr/local/sbin/chalk-meeting-bootstrap]
