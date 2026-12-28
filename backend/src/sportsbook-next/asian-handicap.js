export function splitAsianHandicapLine(value) {
  const line=typeof value==="number"?value:
    typeof value==="string"&&/^[+-]?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)$/.test(value.trim())
      ?Number(value.trim()):NaN;
  if(!Number.isFinite(line)||Math.abs(line)>4||
     Math.abs(line*4-Math.round(line*4))>1e-8)return null;
  const quarter=Math.abs(Math.abs(line*2)-Math.round(Math.abs(line*2)))>1e-8;
  if(!quarter)return [Number(line.toFixed(4))];
  const lower=Number((line-0.25).toFixed(4));
  const upper=Number((line+0.25).toFixed(4));
  if(Math.abs(lower)>4||Math.abs(upper)>4)return null;
  return [lower,upper];
}

