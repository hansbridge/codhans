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
  if (pairing.step === "start") return el("p.rm-note", {}, "페어링 코드를 만드는 중…");
  if (pairing.step === "code") {
    return el("section.rm-pair", {}, [
      qrSvg(pairing.link),
      el("div.rm-pair-text", {}, [
        el("p.rm-label", {}, "다른 기기에서 이 페어링 코드를 입력하거나 QR을 스캔하세요"),
        el("strong.rm-code", {}, `${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`),
        el("p.rm-note", {}, [
          "다른 PC 코단스의 「다른 PC 원격 제어」, 휴대폰 코단스의 「에이전트」, 또는 브라우저에서 ",
          el("span.rm-link", {}, pairing.link.replace(/#.*/, "")),
          " — 5분 동안 쓸 수 있어요.",
        ]),
        el("p.rm-warn", {}, "본인 기기만 연결하세요. 연결한 기기는 이 PC의 에이전트에게 메시지를 보낼 수 있어요."),
        el("button.btn", { type: "button", onclick: onCancel }, "취소"),
      ]),
    ]);
  }
  if (pairing.step === "confirm") {
    const commands = el("input", { type: "checkbox", checked: true });
    return el("section.rm-pair.confirm", {}, [
      el("div.rm-pair-text", {}, [
        el("p.rm-label", {}, `「${pairing.name}」이(가) 연결하려고 해요`),
        el("strong.rm-code", {}, pairing.check),
        el("p.rm-note", {}, "기기 화면에 보이는 확인 코드와 같을 때만 연결하세요. 기기 화면의 남은 시간 안에 누르면 돼요."),
        el("label.rm-check", {}, [
          commands,
          el("span", {}, "이 기기에서 명령 허용 — 에이전트의 허용 카드를 이 기기에서도 누를 수 있어요"),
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
  if (pairing.step === "done") return el("p.rm-done", {}, `「${pairing.name}」을(를) 페어링했어요.`);
  return el("p.rm-fail", {}, pairing.why || "페어링하지 못했어요");
}

function serverRow(server, repaint) {
  if (!server) {
    return el("section.rm-server.none", {}, [
      el("p.rm-label", {}, "내 서버가 아직 없어요"),
      el("p.rm-note", {}, [
        "원격 제어는 내 Cloudflare 계정(무료)에 배포한 서버를 거쳐요. ",
        el("a", { href: SERVER_GUIDE, target: "_blank" }, "배포 방법"),
        "을 따라 버튼 한 번으로 배포한 뒤 주소를 입력해 주세요.",
      ]),
      el(
        "button.btn.primary",
        { type: "button", onclick: async () => (await connectServerDialog()) && repaint() },
        "내 서버 연결",
      ),
    ]);
  }
  return el("section.rm-server", {}, [
    el("span.rm-label", {}, "내 서버"),
    el("span.rm-link", {}, server.replace(/^https:\/\//, "")),
    el("button.btn.small", { type: "button", onclick: () => showServerKey() }, "서버 키 보기"),
    el(
      "button.btn.small",
      { type: "button", onclick: async () => (await connectServerDialog()) && repaint() },
      "변경",
    ),
  ]);
}

function deviceList(devices) {
  if (!devices.length) return el("p.rm-note", {}, "아직 페어링한 기기가 없어요.");
  return el(
    "ul.rm-devices",
    {},
    devices.map((device) =>
      el("li", {}, [
        el(`span.rm-dot${device.online ? ".on" : ""}`, { title: device.online ? "연결됨" : "연결 끊김" }),
        el("span.rm-name", {}, device.name),
        el(
          "span.rm-when",
          {},
          [device.online ? "연결됨" : `${timeAgo(device.at)} 마지막 연결`, device.push ? " · 알림 받음" : ""].join(""),
        ),
        el("label.rm-allow", { title: "끄면 허용 카드는 이 PC에서만 눌러요" }, [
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
                "그 기기는 더 이상 이 PC의 대화를 보거나 메시지를 보낼 수 없어요.",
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

  const paint = () => {
    const now = remoteState();
    setChildren(
      body,
      serverRow(now.server, paint),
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
          el("small", {}, now.on ? (now.connected ? "켜짐 · 중계 서버에 연결됨" : "켜짐 · 중계 서버에 연결 중…") : "꺼짐"),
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
          el("small", {}, "PC를 켜면 알림 영역에서 백그라운드로 시작해 휴대폰과 연결돼요. 원격 제어를 켜면 함께 켜져요."),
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
        "대화는 기기끼리만 아는 키로 암호화해 내 서버를 거쳐요. 서버도 내용을 볼 수 없어요. 코단스는 Anthropic·OpenAI와 관계없는 개인 도구예요.",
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
