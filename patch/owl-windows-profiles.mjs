// The two-archive Windows installer and verifier share the same fail-closed profiles.
export const windowsOwlProfiles = {
  // Windows Store package 26.1218.6710.0; exact official source digests.
  '26.1218.51550': {
    headerPicker: 'shared',
    hashes: {
      'app.asar': '989c8e9108b1cc6c60e794d6ab3269371a77a18e3cd2de274294219b9e2b3475',
      'webview.asar': '8e54adc3b708eadda820e26873107b793e1c56575cd3cf5752722a67459699f0',
    },
  },
  '26.1215.22330': {
    headerPicker: false,
    hashes: {
      'app.asar': '636b51878dab139640cfa0ec43fec228f7db9db53ced572a3db8e188374afee0',
      'webview.asar': 'dc3edfb8de9da4f54f991f4b43f0a0fbb8e1b7eae78510e5c68de36f1269d4ce',
    },
  },
  '26.1215.40051': {
    headerPicker: false,
    hashes: {
      'app.asar': '51cab95d3b1654037425ff5e08daf706f14d0dfe9504f4f29581020720ae9615',
      'webview.asar': 'e0f9cef95e44df62ee91c41cfe5b78b6fbd17ba1945da8918bcb6ea2b2276db9',
    },
  },
};
