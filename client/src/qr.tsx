// QR — receive & scan (TEST MODE ONLY).
//
// Shared by the Player Wallet and the Admin console. A receive QR
// encodes one player's test pay string ("endingworld:test:<UPI ID or
// mobile>") — it never encodes a password, token or real payment
// credential. The scanner uses the device camera when the browser
// allows it (getUserMedia + jsQR decoding, frame by frame) and always
// offers manual entry as a fallback, so a denied / missing camera can
// never block a send. Every send is simulated test money: the server
// moves it between test wallets and logs it; no real payment happens.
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
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [status, setStatus] = useState<
    "idle" | "starting" | "scanning" | "denied" | "unsupported"
  >("idle");
  const [error, setError] = useState("");

  const stop = () => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };
  useEffect(() => stop, []);

  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("unsupported");
      return;
    }
    setStatus("starting");
    setError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      await video.play();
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
              stop();
              setStatus("idle");
              onCodeRef.current(code.data);
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (e) {
      stop();
      setStatus("denied");
      setError(
        e instanceof Error ? e.message : "The camera could not be opened.",
      );
    }
  };

  if (status === "idle" || status === "denied" || status === "unsupported") {
    return (
      <div>
        <button
          type="button"
          onClick={start}
          className="border border-[var(--accent)] px-3 py-2 text-sm font-bold text-[var(--accent)]"
        >
          Open camera scanner
        </button>
        {status === "denied" && (
          <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
            Camera unavailable ({error || "permission denied"}). Use manual
            entry below instead — it works the same way.
          </p>
        )}
        {status === "unsupported" && (
          <p className="mt-1 text-sm text-[var(--dim)]">
            This browser has no camera access. Use manual entry below
            instead — it works the same way.
          </p>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="relative border border-[var(--accent)] bg-black">
        <video
          ref={videoRef}
          playsInline
          muted
          className="block aspect-[4/3] w-full object-cover"
        />
        <p className="absolute inset-x-0 bottom-0 bg-black/60 px-2 py-1 text-center text-xs text-white">
          {status === "starting"
            ? "Starting camera…"
            : "Point the camera at an Ending World QR code"}
        </p>
      </div>
      <canvas ref={canvasRef} className="hidden" aria-hidden="true" />
      <button
        type="button"
        onClick={() => {
          stop();
          setStatus("idle");
        }}
        className="mt-2 border border-[var(--border)] px-3 py-1 text-sm"
      >
        Close camera
      </button>
    </div>
  );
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
