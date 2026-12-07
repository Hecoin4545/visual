const paths = {
  video:'<rect x="3" y="6" width="13" height="12" rx="3"/><path d="m16 10 5-3v10l-5-3"/>',
  'video-off':'<path d="m3 3 18 18M10 6h3a3 3 0 0 1 3 3v1l5-3v10l-5-3M16 17a3 3 0 0 1-3 1H6a3 3 0 0 1-3-3V9a3 3 0 0 1 2-2.8"/>',
  wave:'<path d="M3 10v4m4-7v10m5-15v20m5-15v10m4-7v4"/>',
  volume:'<path d="m11 5-5 4H3v6h3l5 4zM15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
  mute:'<path d="m11 5-5 4H3v6h3l5 4zm5 4 6 6m0-6-6 6"/>',
  help:'<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4.1 1.9c-1 .8-1.6 1.1-1.6 2.8m0 3h.01"/>',
  globe:'<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
  chevron:'<path d="m6 9 6 6 6-6"/>',
  mic:'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-4 0h8"/>',
  pause:'<path d="M8 5v14m8-14v14" stroke-width="3.5"/>',
  repeat:'<path d="M4 10a8 8 0 1 1 .6 6M4 4v6h6"/>',
  stop:'<rect x="5" y="5" width="14" height="14" rx="3"/>',
  switch:'<path d="M4 8h14l-3-3m5 11H6l3 3M18 8l-3 3m-9 5 3-3"/>',
  message:'<path d="M20 13a3 3 0 0 1-3 3H9l-5 4V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z"/><path d="M8 8h8m-8 4h5"/>',
  chat:'<path d="M5 16 2 19V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7z"/><path d="M9 18h7l5 3V10"/>',
  shield:'<path d="M12 2c3 2 6 3 9 3v6c0 4-3 8-9 11-6-3-9-7-9-11V5c3 0 6-1 9-3z"/><path d="m8.5 11.5 2.5 2.5 4.5-5"/>',
  expand:'<path d="M8 3H3v5m13-5h5v5m0 8v5h-5M3 16v5h5"/>',
  spark:'<path d="m11 3 2.1 6.1L19 11l-5.9 2-2.1 6-2.2-6L3 11l5.8-1.9zM19 2v4m-2-2h4"/>',
  scan:'<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3"/><circle cx="12" cy="12" r="3"/>',
  text:'<path d="M3 7V4h18v3M8 9h8m-4 0v9m-3 0h6M3 17v3h18v-3"/>',
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  play:'<path d="m8 5 10 7-10 7z"/>',
  x:'<path d="m6 6 12 12M18 6 6 18"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10h.01"/>'
};

export function icon(name) {
  return '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">' + paths[name] + '</svg>';
}

export function setupVisuals() {
  document.querySelectorAll('[data-icon]').forEach(el => {
    el.outerHTML = icon(el.dataset.icon);
  });
  const heights = [3,5,8,5,12,7,17,9,23,14,29,18,34,22,16,10];
  document.querySelectorAll('.wave').forEach(wave => {
    heights.forEach(height => {
      const bar = document.createElement('b');
      bar.style.height = height + 'px';
      wave.append(bar);
    });
  });
  const canvas = document.getElementById('landscape');
  const observer = new ResizeObserver(() => drawContours(canvas));
  observer.observe(canvas);
}

// Contour lines are an offline viewfinder illustration. Never pass it to the model.
function drawContours(canvas) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const glow = ctx.createLinearGradient(0, height, width, 0);
  glow.addColorStop(0, '#1c4c40');
  glow.addColorStop(.45, '#112e28');
  glow.addColorStop(1, '#173b32');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = 'rgba(163,213,185,.17)';
  for (let y=8; y<height; y+=16) for (let x=8; x<width; x+=16) ctx.fillRect(x,y,1,1);

  // Sample a smooth height field, then interpolate its isolines on a small grid.
  const cell = 6, cols = Math.ceil(width/cell)+1, rows = Math.ceil(height/cell)+1;
  const field = new Float32Array(cols*rows);
  for (let j=0; j<rows; j++) for (let i=0; i<cols; i++) {
    const x=i*cell/width, y=j*cell/height;
    const ridge = (cx,cy,sx,sy) => Math.exp(-(((x-cx)/sx)**2+((y-cy)/sy)**2));
    field[j*cols+i] = 1.1*ridge(.035,.92,.43,.44) + .68*ridge(.29,1.12,.20,.32)
      + 1.02*ridge(1.04,.12,.33,.57) + .31*ridge(.78,-.16,.31,.32)
      + .17*Math.sin(9*x+3*y+.6*Math.sin(y*9)) + .08*Math.sin(11*y-3*x) + .035*Math.sin(18*x+9*y);
  }
  for (let k=0;k<37;k++) {
    const level=.115+k*.033;
    ctx.beginPath();
    for (let j=0;j<rows-1;j++) for (let i=0;i<cols-1;i++) {
      const pos=j*cols+i, a=field[pos], b=field[pos+1], c=field[pos+cols+1], d=field[pos+cols];
      if (Math.min(a,b,c,d)>level || Math.max(a,b,c,d)<level) continue;
      const points=[];
      const x=i*cell, y=j*cell;
      if ((a>level)!==(b>level)) points.push([x+cell*(level-a)/(b-a),y]);
      if ((b>level)!==(c>level)) points.push([x+cell,y+cell*(level-b)/(c-b)]);
      if ((d>level)!==(c>level)) points.push([x+cell*(level-d)/(c-d),y+cell]);
      if ((a>level)!==(d>level)) points.push([x,y+cell*(level-a)/(d-a)]);
      for (let p=1;p<points.length;p+=2) {ctx.moveTo(...points[p-1]);ctx.lineTo(...points[p]);}
    }
    ctx.strokeStyle = k%5===0 ? 'rgba(135,207,168,.40)' : 'rgba(111,183,149,.24)';
    ctx.lineWidth=k%5===0?1.1:.85;ctx.stroke();
  }
  const shade=ctx.createRadialGradient(width*.5,height*.5,8,width*.5,height*.5,width*.37);
  shade.addColorStop(0,'rgba(12,39,32,.60)');shade.addColorStop(1,'rgba(12,39,32,0)');
  ctx.fillStyle=shade;ctx.fillRect(0,0,width,height);
}
