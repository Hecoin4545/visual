// Use a recent browser fix when available. Some devices can only provide
// network-based positioning, especially indoors.
export async function checkInPosition(geo, secure) {
  if (!secure) throw new Error('Open Drishti over HTTPS or localhost to share location.');
  if (!geo) throw new Error('This browser does not offer location access.');
  const locate = enableHighAccuracy => new Promise((resolve, reject) =>
    geo.getCurrentPosition(resolve, reject, {enableHighAccuracy, maximumAge: 30000, timeout: 8000}));
  try {
    return await locate(true);
  } catch (first) {
    let error = first;
    if (first.code === 2 || first.code === 3) {
      try { return await locate(false); } catch (retry) { error = retry; }
    }
    throw new Error(error.code === 1
      ? 'Location access is blocked. Allow location in your browser’s site settings and your device settings.'
      : 'Your device could not find a location. Check that location services are on and try again.');
  }
}
