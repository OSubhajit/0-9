# Withdrawal receipt manual QA checklist

Not yet performed on real devices. Use staging/test accounts only.

## iOS (Safari)
- [ ] Claim winnings; PDF downloads/opens; layout, QR, IST time correct
- [ ] Download fresh receipt; confirm warning understood; old PDF QR rejected by admin scan
- [ ] Admin camera scan of player screen QR; permission prompt; confirm screen details
- [ ] Collect; player history shows Collected; treasury balance updates

## Android (Chrome)
- [ ] Same download, scan, collect, history checks
- [ ] Printed receipt scan under indoor/outdoor light
- [ ] Screenshot of QR presented after collection: no second credit

## Desktop
- [ ] PDF opens in browser reader; print preview A4, QR sharp, text not clipped
- [ ] Admin paste-payload fallback when camera unavailable
- [ ] Treasury history/redistribution walkthrough; over-amount error clear

## Printed receipt
- [ ] QR scans from paper at arm's length; damaged/creased copy behaviour
- [ ] Expired (7-day) and revoked receipts show clear admin errors
- [ ] Receipt wording: virtual currency, not cash/bank, present-to-admin instructions
