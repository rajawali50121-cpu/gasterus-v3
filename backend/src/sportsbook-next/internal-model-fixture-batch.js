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
