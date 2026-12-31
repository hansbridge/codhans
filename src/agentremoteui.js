// 코단스 — 원격 제어 창(일하는 PC 쪽): 켜고 끄기, 윈도우 시작 시 실행, 기기 페어링(6자리·QR·4자리 확인),
// 페어링한 기기 목록·기기별 명령 허용·해제 (2026-12-08, 기기별 허용 2026-12-09)
import qrcode from "qrcode-generator";
import { el, icon, setChildren, dialog, confirmDialog } from "./ui.js";
import {
  remoteState,
  onRemote,
  setRemoteOn,
  setDeviceAllow,
  startPairing,
  removeDevice,
} from "./agentremote.js";
import { timeAgo } from "./agentnames.js";
import { connectServerDialog, showServerKey, SERVER_GUIDE } from "./myserver.js";
import { autostartOn, setAutostart } from "./trayhost.js";

function qrSvg(text) {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const holder = el("div.rm-qr");
  holder.innerHTML = code.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  return holder;
}

function pairingView(pairing, onCancel) {
  if (!pairing) return null;
  if (pairing.step === "start") return el("p.rm-note", {}, "페어링 코드 생성 중…");
  if (pairing.step === "code") {
    return el("section.rm-pair", {}, [
      qrSvg(pairing.link),
      el("div.rm-pair-text", {}, [
        el("p.rm-label", {}, "휴대폰 카메라로 QR 코드 스캔 또는 다른 기기에 페어링 코드 입력"),
        el("strong.rm-code", {}, `${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`),
        el("p.rm-note", {}, [
          "입력 위치: 다른 PC 코단스의 「다른 PC 원격 제어」, 휴대폰 코단스의 「AI」, 브라우저 ",
          el("span.rm-link", {}, pairing.link.replace(/#.*/, "")),
          " · 유효 시간 5분",
        ]),
        el(
          "p.rm-warn",
          {},
          "연결한 기기는 이 PC의 에이전트에게 메시지를 보낼 수 있으므로 본인 기기만 연결해야 합니다.",
        ),
        el("button.btn", { type: "button", onclick: onCancel }, "취소"),
      ]),
    ]);
  }
  if (pairing.step === "confirm") {
    const commands = el("input", { type: "checkbox", checked: true });
    return el("section.rm-pair.confirm", {}, [
      el("div.rm-pair-text", {}, [
        el("p.rm-label", {}, `「${pairing.name}」 연결 요청`),
        el("strong.rm-code", {}, pairing.check),
        el(
          "p.rm-note",
          {},
          "연결하려는 기기에도 같은 번호가 표시됩니다. 번호가 다르면 다른 기기의 요청이므로 「거부」를 선택합니다.",
        ),
        el("label.rm-check", {}, [
          commands,
          el(
            "span",
            {},
            "이 기기에서 명령 허용 — 에이전트가 요청한 명령 실행을 이 기기에서도 승인",
          ),
        ]),
        el("div.rm-row", {}, [
          el(
            "button.btn.primary",
            { type: "button", onclick: () => pairing.control.allow(true, commands.checked) },
            "연결",
          ),
          el("button.btn", { type: "button", onclick: () => pairing.control.allow(false) }, "거부"),
        ]),
      ]),
    ]);
  }
  if (pairing.step === "done") return el("p.rm-done", {}, `「${pairing.name}」 페어링 완료`);
  return el("p.rm-fail", {}, pairing.why || "페어링 실패");
}

/** 서버가 왜 필요한지와 끝까지의 순서를 보인다. 켜기·페어링은 서버를 연결한 뒤에만 나온다 */
function connectView(onConnect) {
  const node = (name, label) => el("span.rm-node", {}, [icon(name), label]);
  const step = (title, text, action) =>
    el("li", {}, [el("div", {}, [el("strong", {}, title), el("p", {}, text)]), action || null]);
  return el("section.rm-connect", {}, [
    el(
      "p",
      {},
      "휴대폰이나 다른 PC에서 이 PC의 에이전트 대화를 확인하고, 이어서 지시하는 기능입니다.",
    ),
    el(
      "div.rm-route",
      { role: "img", "aria-label": "휴대폰·다른 PC, 내 서버, 이 PC 순서로 연결" },
      [
        node("phone", "휴대폰·다른 PC"),
        el("i"),
        node("cloud", "내 서버"),
        el("i"),
        node("monitor", "이 PC"),
      ],
    ),
    el("h3", {}, "내 서버가 필요한 이유"),
    el(
      "p",
      {},
      "공유기나 회사 방화벽 안에 있는 PC에는 외부 휴대폰이 바로 접속할 수 없어, 두 기기를 이어 주는 서버가 필요합니다. " +
        "코단스는 공용 서버를 운영하지 않고 사용자의 Cloudflare 계정에 서버를 두기 때문에, 대화가 다른 사람의 서버를 거치지 않습니다.",
    ),
    el("h3", {}, "연결 순서"),
    el("ol.rm-steps", {}, [
      step(
        "서버 배포",
        "Cloudflare 계정에 코단스 서버를 설치합니다. 무료 플랜으로 충분하고, 한 번 배포한 서버를 모든 기기에서 함께 사용합니다.",
        el("a.btn", { href: SERVER_GUIDE, target: "_blank" }, "배포 방법"),
      ),
      step(
        "내 서버 연결",
        "배포 후 표시되는 주소를 입력해 이 PC를 서버에 등록합니다. 이미 배포한 서버가 있으면 여기부터 시작합니다.",
        el("button.btn.primary", { type: "button", onclick: onConnect }, "내 서버 연결"),
      ),
      step(
        "기기 페어링",
        "서버를 연결하면 이 창에 QR 코드를 만드는 버튼이 표시됩니다. 휴대폰으로 스캔하면 연결이 끝납니다.",
      ),
    ]),
  ]);
}

function serverRow(server, onConnect) {
  return el("section.rm-server", {}, [
    el("span.rm-label", {}, "내 서버"),
    el("span.rm-link", {}, server.replace(/^https:\/\//, "")),
    el("button.btn.small", { type: "button", onclick: () => showServerKey() }, "다른 PC 추가"),
    el("button.btn.small", { type: "button", onclick: onConnect }, "변경"),
  ]);
}

function deviceList(devices) {
  if (!devices.length)
    return el(
      "p.rm-note",
      {},
      "페어링한 기기가 없습니다. 「기기 페어링」으로 휴대폰이나 다른 PC를 연결합니다.",
    );
  return el(
    "ul.rm-devices",
    {},
    devices.map((device) =>
      el("li", {}, [
        el(`span.rm-dot${device.online ? ".on" : ""}`, {
          title: device.online ? "연결됨" : "연결 끊김",
        }),
        el("span.rm-name", {}, device.name),
        el(
          "span.rm-when",
          {},
          [
            device.online ? "연결됨" : `마지막 연결 ${timeAgo(device.at)}`,
            device.push ? " · 알림 사용" : "",
          ].join(""),
        ),
        el("label.rm-allow", { title: "해제 시 허용 카드는 이 PC에서만 처리" }, [
          el("input", {
            type: "checkbox",
            checked: device.allow,
            onchange: (event) => setDeviceAllow(device.dev, event.target.checked),
          }),
          "명령 허용",
        ]),
        el(
          "button.btn.small",
          {
            type: "button",
            onclick: async () => {
              const yes = await confirmDialog(
                `「${device.name}」 페어링 해제`,
                "이 기기에서 더 이상 이 PC의 대화를 보거나 메시지를 보낼 수 없습니다.",
                "해제",
                { danger: true },
              );
              if (yes) removeDevice(device.dev);
            },
          },
          "해제",
        ),
      ]),
    ),
  );
}

export function openRemoteDialog() {
  const body = el("div.rm");
  let pairing = null;
  let autostart = null;

  /** 원격 제어 창에서 서버를 연결하면 켜기까지 이어서 한다 */
  const connect = async () => {
    if (!(await connectServerDialog())) return;
    await setRemoteOn(true);
    autostart = await autostartOn().catch(() => false);
    paint();
  };

  const paint = () => {
    const now = remoteState();
    if (!now.server) return setChildren(body, connectView(connect));
    setChildren(
      body,
      serverRow(now.server, connect),
      el("label.rm-switch", {}, [
        el("input", {
          type: "checkbox",
          checked: now.on,
          onchange: async (event) => {
            await setRemoteOn(event.target.checked);
            autostart = await autostartOn().catch(() => false);
            paint();
          },
        }),
        el("span", {}, [
          el("strong", {}, "원격 제어"),
          el(
            "small",
            {},
            now.on
              ? now.connected
                ? "켜짐 · 내 서버에 연결됨"
                : "켜짐 · 내 서버에 연결 중…"
              : "꺼짐",
          ),
        ]),
      ]),
      el("label.rm-switch", {}, [
        el("input", {
          type: "checkbox",
          checked: Boolean(autostart),
          disabled: autostart === null,
          onchange: async (event) => {
            await setAutostart(event.target.checked).catch(() => {});
            autostart = await autostartOn().catch(() => false);
            paint();
          },
        }),
        el("span", {}, [
          el("strong", {}, "윈도우 시작 시 실행"),
          el(
            "small",
            {},
            "휴대폰 연결은 이 PC에서 코단스가 실행 중일 때만 유지됩니다. PC를 켤 때 알림 영역에서 자동으로 실행하며, 원격 제어를 켜면 함께 켜집니다.",
          ),
        ]),
      ]),
      el("h3.rm-head", {}, "페어링한 기기"),
      deviceList(now.devices),
      pairingView(pairing, () => {
        pairing?.control?.cancel();
        pairing = null;
        paint();
      }),
      pairing && pairing.step !== "done" && pairing.step !== "fail"
        ? null
        : el(
            "button.btn.primary.rm-add",
            {
              type: "button",
              onclick: () => {
                pairing = { step: "start" };
                const control = startPairing((next) => {
                  pairing = { ...next, control };
                  paint();
                });
                pairing.control = control;
                paint();
              },
            },
            [icon("plus"), "기기 페어링"],
          ),
      el(
        "p.rm-foot",
        {},
        "대화는 페어링한 기기만 가진 키로 암호화해 내 서버로 전송되며, 서버에서도 내용을 볼 수 없습니다. 코단스는 Anthropic·OpenAI와 관계없는 개인 도구입니다.",
      ),
    );
  };

  const stop = onRemote(paint);
  paint();
  autostartOn()
    .catch(() => false)
    .then((on) => {
      autostart = on;
      paint();
    });
  return dialog({
    title: "원격 제어",
    body,
    wide: true,
    buttons: [{ label: "닫기", value: null }],
  }).then(() => {
    stop();
    pairing?.control?.cancel();
  });
}
