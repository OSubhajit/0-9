// QR — receive & scan (TEST MODE ONLY).
//
// Shared by the Player Wallet and the Admin console. A receive QR
// encodes one player's test pay string ("endingworld:test:<UPI ID or
// mobile>") — it never encodes a password, token or real payment
// credential. The scanner uses the device camera when the browser
// allows it (getUserMedia + jsQR decoding, frame by frame) and always
// offers manual entry as a fallback, so a denied / missing camera can
// never block a send. iOS Safari notes: the camera is requested only
// from the tap handler (user gesture), the <video> carries playsInline
// + muted + autoPlay, the rear camera is preferred with `ideal` (with
// a plain { video: true } fallback on OverconstrainedError), and every
// failure shows a plain-language message instead of a blank scanner.
// Every send is simulated test money: the server moves it between
// test wallets and logs it; no real payment happens.
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import jsQR from "jsqr";

export function QrCodeImage({ value }: { value: string }) {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let live = true;
    QRCode.toString(value, {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
      width: 192,
    })
      .then((s) => {
        if (live) setSvg(s);
      })
      .catch(() => {
        if (live) setSvg("");
      });
    return () => {
      live = false;
    };
  }, [value]);
  if (!svg) {
    return (
      <p className="py-8 text-center text-sm text-[var(--dim)]">
        Drawing QR code…
      </p>
    );
  }
  // The SVG is generated locally by the qrcode library from the pay
  // string above — no remote image, no user input inside it.
  return (
    <div
      className="mx-auto w-fit bg-white p-2 [&>svg]:block [&>svg]:h-48 [&>svg]:w-48"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function QrScanner({ onCode }: { onCode: (code: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef(0);
  const runRef = useRef(0);
  const successTimerRef = useRef<number | null>(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [status, setStatus] = useState<
    | "idle"
    | "starting"
    | "scanning"
    | "success"
    | "denied"
    | "unsupported"
  >("idle");
  const [error, setError] = useState("");
  const [videoReady, setVideoReady] = useState(false);
  const [scannedCode, setScannedCode] = useState("");

  const stop = () => {
    cancelAnimationFrame(rafRef.current);
    if (successTimerRef.current !== null) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
    // Clear the element as well as stopping the tracks: on iOS a
    // detached stream can leave a frozen last frame behind.
    const video = videoRef.current;
    if (video) video.srcObject = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setVideoReady(false);
  };
  useEffect(() => stop, []);
  // React sets `muted` as a DOM property only, so the attribute is
  // absent from the markup — iOS Safari wants the attribute present,
  // so set it directly on the element.
  useEffect(() => {
    videoRef.current?.setAttribute("muted", "");
  }, []);

  const close = () => {
    // Invalidate any in-flight start() so a late camera promise can
    // never attach a stream after the user closed the scanner.
    runRef.current += 1;
    stop();
    setStatus("idle");
  };

  // Dismiss a camera error and go back to the idle button. Retrying
  // also clears it (start() sets the error to ""), but a tap that
  // fails again looks identical to the old message staying put, so
  // the user needs an explicit way to clear it.
  const dismissError = () => {
    setStatus("idle");
    setError("");
  };

  const start = async () => {
    // start() is only ever called from the button's onClick, so the
    // camera request always runs inside a user gesture — iOS Safari
    // requires that. Never call this on mount.
    if (
      status !== "idle" &&
      status !== "denied" &&
      status !== "unsupported"
    ) {
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("unsupported");
      return;
    }
    const run = ++runRef.current;
    setStatus("starting");
    setError("");
    setVideoReady(false);
    setScannedCode("");
    // iOS Safari rejects an exact facingMode outright on devices that
    // cannot satisfy it, so prefer the rear camera with `ideal` and
    // fall back to any camera on OverconstrainedError. Permission and
    // hardware errors are NOT retried: a second prompt would not help.
    const attempts: MediaStreamConstraints[] = [
      { video: { facingMode: { ideal: "environment" } } },
      { video: true },
    ];
    let stream: MediaStream | null = null;
    let lastError: unknown = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (e) {
        lastError = e;
        if (e instanceof DOMException && e.name === "OverconstrainedError") {
          continue;
        }
        break;
      }
    }
    if (run !== runRef.current) {
      stream?.getTracks().forEach((t) => t.stop());
      return;
    }
    if (!stream) {
      stop();
      setStatus("denied");
      setError(cameraErrorMessage(lastError));
      return;
    }
    streamRef.current = stream;
    const video = videoRef.current;
    if (!video) {
      stop();
      setStatus("denied");
      setError(cameraErrorMessage(null));
      return;
    }
    video.srcObject = stream;
    try {
      // playsInline + muted + autoPlay (attributes on the element)
      // let iOS play muted video without a fresh gesture; awaiting
      // play() here also surfaces a real failure instead of hanging.
      await video.play();
    } catch (e) {
      if (run !== runRef.current) {
        stop();
        return;
      }
      if (video.paused) {
        stop();
        setStatus("denied");
        setError(cameraErrorMessage(e));
        return;
      }
    }
    if (run !== runRef.current) {
      stop();
      return;
    }
    setVideoReady(true);
    setStatus("scanning");
    const tick = () => {
      const v = videoRef.current;
      const canvas = canvasRef.current;
      if (v && canvas && v.readyState === v.HAVE_ENOUGH_DATA) {
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height);
          if (code?.data) {
            cancelAnimationFrame(rafRef.current);
            // Brief success highlight before closing, so the user sees
            // the scan land instead of the view vanishing instantly.
            setScannedCode(code.data);
            setStatus("success");
            successTimerRef.current = window.setTimeout(() => {
              successTimerRef.current = null;
              if (run !== runRef.current) return;
              stop();
              setStatus("idle");
              onCodeRef.current(code.data);
            }, 380);
            return;
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  // The video area opens ONLY once a stream is attached and playing
  // (videoReady). During "starting" the black video box is not shown
  // at all — it used to flash on screen while getUserMedia was still
  // pending, and on a camera-less device it flashed and then vanished
  // when the error arrived. The <video> element stays mounted inside
  // the collapsed (0fr, overflow-hidden) container so start() can
  // attach the stream to it; it is clipped, not visible, until ready.
  const open =
    videoReady && (status === "scanning" || status === "success");
  const showOpenButton =
    status === "idle" || status === "denied" || status === "unsupported";

  return (
    <div>
      {showOpenButton && (
        <button
          type="button"
          onClick={start}
          className="border border-[var(--accent)] px-3 py-2 text-sm font-bold text-[var(--accent)]"
        >
          Open camera scanner
        </button>
      )}
      {status === "starting" && (
        <p className="mt-2 flex items-center gap-2 text-sm text-[var(--dim)]">
          <span>Starting camera…</span>
          <button
            type="button"
            onClick={close}
            className="border border-[var(--border)] px-2 py-0.5 text-xs"
          >
            Cancel
          </button>
        </p>
      )}
      {status === "denied" && (
        <div className="mt-1 flex items-start gap-2">
          <p role="alert" className="flex-1 text-sm text-[var(--danger)]">
            {error} Use the manual pay-string entry below instead — it
            works the same way.
          </p>
          <button
            type="button"
            onClick={dismissError}
            aria-label="Dismiss camera error"
            className="shrink-0 border border-[var(--border)] px-2 py-0.5 text-sm leading-5"
          >
            ×
          </button>
        </div>
      )}
      {status === "unsupported" && (
        <div className="mt-1 flex items-start gap-2">
          <p className="flex-1 text-sm text-[var(--dim)]">
            This browser has no camera access. Use the manual pay-string
            entry below instead — it works the same way.
          </p>
          <button
            type="button"
            onClick={dismissError}
            aria-label="Dismiss camera message"
            className="shrink-0 border border-[var(--border)] px-2 py-0.5 text-sm leading-5"
          >
            ×
          </button>
        </div>
      )}
      {/* The video area collapses open/closed with an animated height
          (grid-template-rows trick) instead of appearing instantly, so
          the manual-entry fields below it glide instead of jumping.
          It opens only once the stream is playing (see `open` above):
          while the camera is starting there is no black box on screen
          at all, just the "Starting camera…" line. */}
      <div
        className="qr-scan-collapse"
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
      >
        <div className="qr-scan-collapse-inner">
          <div
            className={`qr-scanview relative mt-2 border border-[var(--accent)] bg-black ${
              open ? "qr-scanview-in" : ""
            }`}
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              onPlaying={() => setVideoReady(true)}
              className={`qr-video block aspect-[4/3] w-full object-cover ${
                videoReady ? "qr-video-ready" : ""
              }`}
            />
            {status === "scanning" && (
              <p className="absolute inset-x-0 bottom-0 bg-black/60 px-2 py-1 text-center text-xs text-white">
                Point the camera at an Ending World QR code
              </p>
            )}
            {status === "success" && (
              <div className="qr-success absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/55 text-white">
                <span className="qr-check" aria-hidden="true">
                  ✓
                </span>
                <span className="text-sm font-bold">Code recognised</span>
                <span className="mono max-w-full truncate px-3 text-xs opacity-80">
                  {scannedCode}
                </span>
              </div>
            )}
          </div>
          <canvas ref={canvasRef} className="hidden" aria-hidden="true" />
          <button
            type="button"
            onClick={close}
            tabIndex={open ? undefined : -1}
            className="mt-2 border border-[var(--border)] px-3 py-1 text-sm"
          >
            Close camera
          </button>
        </div>
      </div>
    </div>
  );
}

// Plain-language camera failures. iOS Safari's raw messages ("The
// request is not allowed by the user agent…") tell the user nothing
// useful, so each failure names what happened and what to do next.
function cameraErrorMessage(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  switch (name) {
    case "NotAllowedError":
      return "Camera access was blocked. On iPhone: open Settings → Safari → Camera → Allow, then tap “Open camera scanner” again.";
    case "NotFoundError":
      return "No camera was found on this device.";
    case "NotReadableError":
      return "The camera is busy — another app may be using it. Close other camera apps and try again.";
    case "OverconstrainedError":
      return "This device’s camera could not be opened with these settings.";
    default:
      return e instanceof Error && e.message
        ? `The camera could not be opened (${e.message}).`
        : "The camera could not be opened.";
  }
}

export type QrSendResult = {
  recipientName: string;
  recipientPhone: string;
  amount: number;
  ref: string;
};

export function QrPanel(props: {
  heading: string;
  payString: string | null;
  identifier: string;
  receiveHint: string;
  sendFromNote?: string;
  sendFn: (args: {
    payString: string;
    amount: number;
  }) => Promise<QrSendResult>;
  onSent: () => void;
}) {
  const [payInput, setPayInput] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sendDone, setSendDone] = useState("");
  const [copied, setCopied] = useState(false);

  const send = async () => {
    const payString = payInput.trim();
    const amount = Number(amountInput);
    if (!payString) {
      setSendError("Scan a QR code or type a test pay string first.");
      setSendDone("");
      return;
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > 50000) {
      setSendError("Enter a whole-number amount between ₹1 and ₹50,000.");
      setSendDone("");
      return;
    }
    setSending(true);
    setSendError("");
    setSendDone("");
    try {
      const res = await props.sendFn({ payString, amount });
      setSendDone(
        `Sent ₹${res.amount} (test money) to ${res.recipientName || res.recipientPhone} · ref ${res.ref}.`,
      );
      setPayInput("");
      setAmountInput("");
      props.onSent();
    } catch (e) {
      setSendError(
        e instanceof Error ? e.message : "The test send could not be completed.",
      );
      setSendDone("");
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      aria-label="QR send and receive"
      className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <h3 className="text-base font-bold">{props.heading}</h3>
      <p className="mt-1 text-sm font-bold text-[var(--accent)]">
        Demo QR — simulated test money only, no real payment.
      </p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        {props.receiveHint} The code below is yours: another player scans it
        (or types the string under it) to send you test money into your
        Deposit Amount.
      </p>

      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <p className="text-sm font-bold tracking-widest text-[var(--dim)]">
            YOUR QR — RECEIVE
          </p>
          {props.payString ? (
            <>
              <div className="mt-2">
                <QrCodeImage value={props.payString} />
              </div>
              <p className="mono mt-2 break-all text-center text-xs">
                {props.payString}
              </p>
              <div className="mt-2 text-center">
                <button
                  type="button"
                  onClick={() => {
                    const done = () => setCopied(true);
                    if (navigator.clipboard?.writeText) {
                      navigator.clipboard
                        .writeText(props.payString ?? "")
                        .then(done)
                        .catch(done);
                    } else {
                      done();
                    }
                    setTimeout(() => setCopied(false), 2000);
                  }}
                  className="border border-[var(--border)] px-3 py-1 text-sm"
                >
                  {copied ? "Copied" : "Copy pay string"}
                </button>
              </div>
              <p className="mt-1 text-center text-xs text-[var(--dim)]">
                Pays to: {props.identifier}
              </p>
            </>
          ) : (
            <p className="mt-2 text-sm text-[var(--dim)]">
              Loading your QR code…
            </p>
          )}
        </div>

        <div>
          <p className="text-sm font-bold tracking-widest text-[var(--dim)]">
            SCAN — SEND
          </p>
          <div className="mt-2">
            <QrScanner
              onCode={(code) => {
                setPayInput(code);
                setSendError("");
                setSendDone(`Scanned: ${code}`);
              }}
            />
          </div>
          <label
            htmlFor="qr-pay-string"
            className="mt-3 block text-xs text-[var(--dim)]"
          >
            Or type / paste a test pay string
          </label>
          <input
            id="qr-pay-string"
            value={payInput}
            onChange={(e) => setPayInput(e.target.value)}
            placeholder="endingworld:test:…"
            className="mono mt-1 w-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm"
          />
          <label
            htmlFor="qr-amount"
            className="mt-2 block text-xs text-[var(--dim)]"
          >
            Amount to send (₹1 – ₹50,000
            {props.sendFromNote ?? ", from your Deposit Amount"})
          </label>
          <input
            id="qr-amount"
            inputMode="numeric"
            value={amountInput}
            onChange={(e) => setAmountInput(e.target.value)}
            placeholder="Amount ₹"
            className="mono mt-1 w-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm"
          />
          <button
            type="button"
            onClick={send}
            disabled={sending}
            className="mt-2 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
          >
            {sending ? "Sending…" : "Send test money by QR"}
          </button>
          {sendError && (
            <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
              {sendError}
            </p>
          )}
          {sendDone && (
            <p role="status" className="mt-1 text-sm text-[var(--win)]">
              {sendDone}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
