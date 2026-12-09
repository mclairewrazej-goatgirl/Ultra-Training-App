// Shared sign-in check for the Claude-powered functions (plan import, coach).
// Only Google accounts listed in the ALLOWED_EMAILS Vercel variable get through,
// so nobody else can spend your Claude API credit.
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyDRiIhhg7Uav6cApyUzea_u_WXSZa5fiZs';

// `feature` names the feature in error messages, e.g. "Plan import".
async function verifyUser(req, feature) {
  const auth = req.headers.authorization || '';
  const idToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!idToken) return { error: 'Please sign in first.', status: 401 };
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!r.ok) return { error: 'Your sign-in has expired. Please reload the app.', status: 401 };
  const data = await r.json();
  const user = data.users && data.users[0];
  const email = user && user.email ? user.email.toLowerCase() : '';
  const allowed = (process.env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return { error: feature + ' isn\'t set up yet: add ALLOWED_EMAILS in Vercel.', status: 500 };
  if (!email || !user.emailVerified || !allowed.includes(email)) return { error: 'This account can\'t use ' + feature.toLowerCase() + '.', status: 403 };
  return { email };
}

module.exports = { verifyUser };
