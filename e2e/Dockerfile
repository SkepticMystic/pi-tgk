# Real terminals on a display that isn't there, with what the renderer needs to run. See README.md.
# Built from the repository root, for x86-64 only: tgk has no other Linux package.
ARG UBUNTU=24.04
FROM node:24-bookworm-slim AS node

FROM ubuntu:${UBUNTU}
ENV DEBIAN_FRONTEND=noninteractive
# libatomic1, libpulse0, libpipewire, libvulkan1 and libdrm2 are for the renderer.
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb openbox xdotool x11-utils x11-xserver-utils xclip xterm imagemagick dbus-x11 \
    libgl1-mesa-dri libglx-mesa0 libegl-mesa0 libegl1 libgl1 libopengl0 \
    libatomic1 libpulse0 libpipewire-0.3-0t64 libvulkan1 libdrm2 \
    libxcursor1 libxrandr2 libxinerama1 libxi6 libxkbcommon-x11-0 libx11-xcb1 \
    fonts-dejavu-core ca-certificates curl xz-utils procps git ripgrep fd-find \
    tmux openssh-server openssh-client \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/*

# The newest Ghostty packaged for each Ubuntu.
RUN case "$(. /etc/os-release && echo "$VERSION_ID")" in \
    24.04) package=1.3.1-0-ppa2/ghostty_1.3.1-0.ppa2_amd64_24.04.deb sha256=478d440153ef544426418efc7d6d8901715359f452c46be29071901a94b8cd47 ;; \
    26.04) package=1.4.0-0-ppa2/ghostty_1.4.0-0.ppa2_amd64_26.04.deb sha256=2d70bf419494362dffb6463d8ff3ab76c3fd1b0e247ea9b0b0aeda5c2fa4c681 ;; \
  esac \
  && curl -fsSL -o /tmp/ghostty.deb "https://github.com/mkasberg/ghostty-ubuntu/releases/download/$package" \
  && echo "$sha256 /tmp/ghostty.deb" | sha256sum --check \
  && apt-get update && apt-get install -y --no-install-recommends /tmp/ghostty.deb \
  && rm -rf /tmp/ghostty.deb /var/lib/apt/lists/*

# It has Kitty graphics but not the placeholders that live views need.
ARG WEZTERM=20240203-110809-5046fc22
ARG WEZTERM_SHA256=86358dab5794a4fb63f7c91dd68d4fdc3da58faad648a58fc77d2bd51c7b0686
ADD --checksum=sha256:${WEZTERM_SHA256} https://github.com/wezterm/wezterm/releases/download/${WEZTERM}/wezterm-${WEZTERM}.Ubuntu22.04.deb /tmp/wezterm.deb
RUN apt-get update && apt-get install -y --no-install-recommends /tmp/wezterm.deb \
  && rm -rf /tmp/wezterm.deb /var/lib/apt/lists/*

ARG KITTY=0.51.1
ARG KITTY_SHA256=d309be978f017dbdcccae175d281092fefe7c8bc64478fa620581604ab0b53c0
ADD --checksum=sha256:${KITTY_SHA256} https://github.com/kovidgoyal/kitty/releases/download/v${KITTY}/kitty-${KITTY}-x86_64.txz /tmp/kitty.txz
RUN mkdir /opt/kitty && tar -xJf /tmp/kitty.txz -C /opt/kitty && rm /tmp/kitty.txz \
  && ln -s /opt/kitty/bin/kitty /opt/kitty/bin/kitten /usr/local/bin/

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# The renderer, downloaded by the code that downloads it for users.
COPY src/install.ts src/renderer.ts /tmp/src/
RUN echo '{"type":"module"}' > /tmp/package.json \
  && node --input-type=module -e 'import { findTg } from "/tmp/src/install.ts"; console.log(await findTg({ tgPath: "", install: "auto", home: "/opt/tgk" }))' \
  && rm -rf /tmp/src /tmp/package.json

# Debian 12's glibc, older than the renderer needs. modes.e2e.ts runs pi on it.
COPY --from=node /lib/x86_64-linux-gnu /opt/debian12

# The same user as outside, who owns the results.
ARG UID=1000
RUN (userdel -r ubuntu 2>/dev/null || true) && useradd -m -u ${UID} -s /bin/bash -p '*' user \
  && mkdir -p -m 1777 /tmp/.X11-unix
USER user
WORKDIR /repo
