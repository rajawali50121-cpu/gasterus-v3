export function isExpectedPrematchTransition(error){
  return error?.code==="INTERNAL_EVENT_NOT_PREMATCH";
}

export function sanitizeErrorMessage(value){
  return String(value||"Unknown pricing publish failure").replace(/[\r\n]+/g," ").slice(0,240);
}
