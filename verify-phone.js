import 'dotenv/config';
import twilio from 'twilio';

const c = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const phone = process.argv[2];
if (!phone) {
  console.error('Usage: node verify-phone.js +2348165235111');
  process.exit(1);
}
const r = await c.validationRequests.create({ phoneNumber: phone, friendlyName: 'Hush phone' });
console.log('Your phone will ring. Answer it and type this code on the keypad:', r.validationCode);