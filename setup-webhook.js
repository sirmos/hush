import 'dotenv/config';
import twilio from 'twilio';

const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_NUMBER, PUBLIC_URL } = process.env;
const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const [num] = await client.incomingPhoneNumbers.list({ phoneNumber: TWILIO_NUMBER, limit: 1 });
if (!num) {
  console.error('Number not found on this account:', TWILIO_NUMBER);
  process.exit(1);
}
const url = `https://${PUBLIC_URL}/voice/incoming`;
await client.incomingPhoneNumbers(num.sid).update({ voiceUrl: url, voiceMethod: 'POST' });
console.log('Webhook set:', num.phoneNumber, '->', url);