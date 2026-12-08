# Connecting Lance to Firebase Auth + Firestore

Right now, Lance runs in **Local Test Mode** so you can test creating accounts, signing in, and reserving nodes right away. To make it live for real users on `lancehost.space`:

## 1. Create a Firebase Project
1. Go to [Firebase Console](https://console.firebase.google.com/) and click **Add project**.
2. Register a **Web app** (`</>`) and copy the `firebaseConfig` object.
3. Paste those values into `config.js` under `window.LANCE_CONFIG.firebase`.

## 2. Enable Sign-In Providers
In **Firebase Console → Authentication → Sign-in method**:
- **Email/Password**: Toggle **Enable**.
- **Google**: Toggle **Enable** and pick a support email.
- **Discord (OIDC)**:
  1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application and copy its **Client ID** and **Client Secret**.
  2. In Firebase Auth → **Add new provider → OpenID Connect**, name it `Discord` (Provider ID: `oidc.discord`), set:
     - **Client ID**: your Discord Client ID
     - **Client Secret**: your Discord Client Secret
     - **Issuer (URL)**: `https://discord.com`
  3. Copy the Firebase **Callback URL** (`https://<your-project>.firebaseapp.com/__/auth/handler`) and add it under **OAuth2 → Redirects** in Discord.
- Add `lancehost.space` under **Authentication → Settings → Authorized domains**.

## 3. Enable Firestore & Security Rules
In **Firebase Console → Firestore Database → Create database** (Production mode), then paste these rules under **Rules**:

```js
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /reservations/{resId} {
      allow create: if request.auth != null && request.resource.data.userId == request.auth.uid;
      allow read, update, delete: if request.auth != null && resource.data.userId == request.auth.uid;
    }
  }
}
```

## 4. (Optional) Instant Discord Notifications
Paste a Discord channel webhook URL into `window.LANCE_CONFIG.discordWebhookUrl` in `config.js` to get pinged every time someone reserves a node.
