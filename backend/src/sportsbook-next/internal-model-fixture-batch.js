export function selectFixtureBatchPage(rows,{limit,batchSequence}={}) {
  if(!Array.isArray(rows)||!Number.isSafeInteger(limit)||limit<1||
     !Number.isSafeInteger(batchSequence)||batchSequence<1) {
    throw new TypeError("INTERNAL_MODEL_FIXTURE_BATCH_INPUT_INVALID");
  }
  if(rows.length===0)return [];
  const pageCount=Math.ceil(rows.length/limit);
  const pageIndex=(batchSequence-1)%pageCount;
  const start=pageIndex*limit;
  return rows.slice(start,start+limit);
}
export function isColdStartFixture({homeMatches,awayMatches}={}) {
  if(!Number.isSafeInteger(homeMatches)||homeMatches<0||
     !Number.isSafeInteger(awayMatches)||awayMatches<0) {
    throw new TypeError("INTERNAL_MODEL_COLD_START_INPUT_INVALID");
  }
  return homeMatches<3&&awayMatches<3;
}

export function shouldShadowColdStartFixture({
  homeMatches,awayMatches,hasMarketSpecificBaseline=false
}={}) {
  if(typeof hasMarketSpecificBaseline!=="boolean") {
    throw new TypeError("INTERNAL_MODEL_COLD_START_INPUT_INVALID");
  }
  return isColdStartFixture({homeMatches,awayMatches})&&!hasMarketSpecificBaseline;
}

