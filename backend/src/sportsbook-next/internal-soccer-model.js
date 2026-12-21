const MAX_GOALS = 12;
const clamp = (value,min,max) => Math.min(max,Math.max(min,value));
const factorial = value => {
  let result=1;
  for(let i=2;i<=value;i++)result*=i;
  return result;
};
function poisson(mean){
  const values=Array.from({length:MAX_GOALS+1},(_,goal)=>
    Math.exp(-mean)*(mean**goal)/factorial(goal)
  );
  const total=values.reduce((sum,value)=>sum+value,0);
  return values.map(value=>value/total);
}
const roundProbability=value=>Number(clamp(value,0.000001,0.999999).toFixed(8));
function splitQuarterLine(value){
  if(!Number.isFinite(value)||Math.abs(value)>20||Math.abs(value*4-Math.round(value*4))>1e-8)
    throw new TypeError("INTERNAL_MODEL_LINE_INVALID");
  if(Math.abs(value*2-Math.round(value*2))<1e-8)return [value];
  const lower=Math.floor(value*2)/2;
  return [lower,lower+0.5];
}
function compareMargin(value){return value>1e-9?"WON":value< -1e-9?"LOST":"PUSH";}
function combineSplit(a,b){
  if(a===b)return a;
  if((a==="WON"&&b==="PUSH")||(a==="PUSH"&&b==="WON"))return "HALF_WON";
  if((a==="LOST"&&b==="PUSH")||(a==="PUSH"&&b==="LOST"))return "HALF_LOST";
  throw new TypeError("INTERNAL_MODEL_SPLIT_INVALID");
}
function invert(status){return status==="WON"?"LOST":status==="LOST"?"WON":status;}
export function calculateAsianSettlementProbabilities(matrix,{marketCode,lineValue}={}){
  if(!Array.isArray(matrix)||!matrix.length||!["SOCCER_ASIAN_HANDICAP_2WAY","SOCCER_TOTALS_2WAY"].includes(marketCode))
    throw new TypeError("INTERNAL_MODEL_SETTLEMENT_INPUT_INVALID");
  const parts=splitQuarterLine(Number(lineValue));
  const states=()=>({FULL_WIN:0,HALF_WIN:0,PUSH:0,HALF_LOSS:0,FULL_LOSS:0});
  const first=states(),second=states();
  const add=(target,status,p)=>{
    const key=({WON:"FULL_WIN",HALF_WON:"HALF_WIN",PUSH:"PUSH",HALF_LOST:"HALF_LOSS",LOST:"FULL_LOSS"})[status];
    target[key]+=p;
  };
  for(const row of matrix){
    if(!Number.isInteger(row.home)||!Number.isInteger(row.away)||!Number.isFinite(row.p)||row.p<0)
      throw new TypeError("INTERNAL_MODEL_SCORE_MATRIX_INVALID");
    const a=[],b=[];
    for(const part of parts){
      if(marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"){
        a.push(compareMargin(row.home-row.away+part));
        b.push(compareMargin(row.away-row.home-part));
      }else{
        const over=compareMargin(row.home+row.away-part);
        a.push(over);b.push(invert(over));
      }
    }
    add(first,parts.length===1?a[0]:combineSplit(a[0],a[1]),row.p);
    add(second,parts.length===1?b[0]:combineSplit(b[0],b[1]),row.p);
  }
  const fair=s=>{
    const win=s.FULL_WIN+0.5*s.HALF_WIN,loss=s.FULL_LOSS+0.5*s.HALF_LOSS;
    if(!(win+loss>0))throw new TypeError("INTERNAL_MODEL_NO_DECISIVE_PROBABILITY");
    return roundProbability(win/(win+loss));
  };
  return {first:{...first,fairProbability:fair(first)},second:{...second,fairProbability:fair(second)}};
}

export function calculateAdaptiveModelBlendBps({
  baseBlendBps,homeMatches,awayMatches,priorMatches=10
}={}){
  if(![baseBlendBps,homeMatches,awayMatches,priorMatches].every(Number.isFinite)||
     !Number.isSafeInteger(baseBlendBps)||baseBlendBps<0||baseBlendBps>5000||
     !Number.isSafeInteger(homeMatches)||homeMatches<0||
     !Number.isSafeInteger(awayMatches)||awayMatches<0||
     !Number.isSafeInteger(priorMatches)||priorMatches<1||priorMatches>100){
    throw new TypeError("INTERNAL_MODEL_BLEND_CONFIDENCE_INPUT_INVALID");
  }
  // Both sides need verified history. Geometric reliability prevents one
  // well-sampled team from masking a cold-start opponent.
  const homeReliability=Math.min(1,homeMatches/priorMatches);
  const awayReliability=Math.min(1,awayMatches/priorMatches);
  const reliability=Math.sqrt(homeReliability*awayReliability);
  return Math.floor(baseBlendBps*reliability);
}

export function calculateSoccerFairMarkets({
  homeRating=1500,awayRating=1500,
  homeMatches=0,awayMatches=0,
  homeGoalsFor=0,homeGoalsAgainst=0,
  awayGoalsFor=0,awayGoalsAgainst=0,
  homeAdvantage=65,homeGoalBaseline=1.45,awayGoalBaseline=1.15
}={}){
  const inputs=[homeRating,awayRating,homeAdvantage,homeGoalBaseline,awayGoalBaseline,
    homeMatches,awayMatches,homeGoalsFor,homeGoalsAgainst,awayGoalsFor,awayGoalsAgainst];
  if(!inputs.every(Number.isFinite)||homeGoalBaseline<=0||awayGoalBaseline<=0||
     homeMatches<0||awayMatches<0||homeGoalsFor<0||homeGoalsAgainst<0||
     awayGoalsFor<0||awayGoalsAgainst<0)
    throw new TypeError("INTERNAL_MODEL_INPUT_INVALID");
  // Shrink small-sample goal rates toward the neutral league prior. Without this,
  // one or two extreme scorelines can saturate attack/defence multipliers and
  // produce implausible prices across an entire fixture batch.
  const LEAGUE_GOALS_PER_TEAM=1.30;
  const PRIOR_MATCHES=10;
  const teamFactor=(goals,matches)=>{
    if(matches<=0)return 1;
    const shrunkRate=(goals+LEAGUE_GOALS_PER_TEAM*PRIOR_MATCHES)/(matches+PRIOR_MATCHES);
    return clamp(Math.sqrt(shrunkRate/LEAGUE_GOALS_PER_TEAM),0.80,1.20);
  };
  const homeAttack=teamFactor(homeGoalsFor,homeMatches);
  const homeDefence=teamFactor(homeGoalsAgainst,homeMatches);
  const awayAttack=teamFactor(awayGoalsFor,awayMatches);
  const awayDefence=teamFactor(awayGoalsAgainst,awayMatches);
  // Elo reliability uses both teams' verified sample counts. One established
  // side can still contribute signal when its opponent is cold-started.
  // The combined sample shrinks the rating effect instead of zeroing it until
  // both teams independently cross the prior-match threshold.
  const ratingReliability=Math.sqrt(Math.min(1,(homeMatches+awayMatches)/(2*PRIOR_MATCHES)));
  const ratingDelta=(homeRating-awayRating+homeAdvantage)*ratingReliability;
  const homeMean=clamp(homeGoalBaseline*Math.exp(clamp(ratingDelta/900,-0.30,0.30))*homeAttack*awayDefence,0.20,4.50);
  const awayMean=clamp(awayGoalBaseline*Math.exp(clamp(-ratingDelta/900,-0.30,0.30))*awayAttack*homeDefence,0.15,4.00);
  function distribution(scale=1){
    const home=poisson(homeMean*scale),away=poisson(awayMean*scale);
    const matrix=[];
    for(let h=0;h<=MAX_GOALS;h++)for(let a=0;a<=MAX_GOALS;a++)
      matrix.push({home:h,away:a,p:home[h]*away[a]});
    const homeWin=matrix.filter(x=>x.home>x.away).reduce((s,x)=>s+x.p,0);
    const draw=matrix.filter(x=>x.home===x.away).reduce((s,x)=>s+x.p,0);
    const awayWin=matrix.filter(x=>x.home<x.away).reduce((s,x)=>s+x.p,0);
    const total=homeWin+draw+awayWin;
    return {matrix,homeWin:homeWin/total,draw:draw/total,awayWin:awayWin/total,
      homeMean:homeMean*scale,awayMean:awayMean*scale};
  }
  const full=distribution(1);
  const half=distribution(0.45);
  const markets=[];
  const add=(marketCode,periodCode,lineValue,selections)=>markets.push({marketCode,periodCode,lineValue,selections});
  function addPeriod(periodCode,prices,totalsLines,handicapLines){
    add("SOCCER_1X2_3WAY",periodCode,null,[
      {selectionCode:"HOME",fairProbability:roundProbability(prices.homeWin)},
      {selectionCode:"DRAW",fairProbability:roundProbability(prices.draw)},
      {selectionCode:"AWAY",fairProbability:roundProbability(1-roundProbability(prices.homeWin)-roundProbability(prices.draw))}
    ]);
    for(const line of totalsLines){
      const p=calculateAsianSettlementProbabilities(prices.matrix,{marketCode:"SOCCER_TOTALS_2WAY",lineValue:line});
      add("SOCCER_TOTALS_2WAY",periodCode,line,[
        {selectionCode:"OVER",fairProbability:p.first.fairProbability},
        {selectionCode:"UNDER",fairProbability:p.second.fairProbability}
      ]);
    }
    for(const line of handicapLines){
      const p=calculateAsianSettlementProbabilities(prices.matrix,{marketCode:"SOCCER_ASIAN_HANDICAP_2WAY",lineValue:line});
      add("SOCCER_ASIAN_HANDICAP_2WAY",periodCode,line,[
        {selectionCode:"HOME_HANDICAP",fairProbability:p.first.fairProbability},
        {selectionCode:"AWAY_HANDICAP",fairProbability:p.second.fairProbability}
      ]);
    }
  }
  addPeriod("FT",full,[0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3,3.25,3.5,3.75,4],[-4,-3.75,-3.5,-3.25,-3,-2.75,-2.5,-2.25,-2,-1.75,-1.5,-1.25,-1,-0.75,-0.5,-0.25,0,0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3,3.25,3.5,3.75,4]);
  // Half-time goals are modelled at 45% of the full-match expected-goal rate.
  // These are distinct HT contracts and settle only against verified period 1 scores.
  addPeriod("HT",half,[0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3],[-3,-2.75,-2.5,-2.25,-2,-1.75,-1.5,-1.25,-1,-0.75,-0.5,-0.25,0,0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.25,2.5,2.75,3]);
  return {
    expectedHomeGoals:Number(full.homeMean.toFixed(4)),
    expectedAwayGoals:Number(full.awayMean.toFixed(4)),
    markets
  };
}

export function selectMainSoccerMarkets(markets){
  const rows=Array.isArray(markets)?markets:[];
  const selected=[];
  for(const periodCode of ["FT","HT"]){
    const period=rows.filter(market=>market?.periodCode===periodCode);
    const oneX2=period.find(market=>market.marketCode==="SOCCER_1X2_3WAY");
    if(oneX2)selected.push(oneX2);
    for(const marketCode of ["SOCCER_TOTALS_2WAY","SOCCER_ASIAN_HANDICAP_2WAY"]){
      const candidates=period.filter(market=>market.marketCode===marketCode&&
        Number.isFinite(Number(market.lineValue))&&Number.isFinite(market.selections?.[0]?.fairProbability));
      candidates.sort((a,b)=>{
        const probabilityDelta=Math.abs(a.selections[0].fairProbability-0.5)-
          Math.abs(b.selections[0].fairProbability-0.5);
        return Math.abs(probabilityDelta)>1e-12?probabilityDelta:
          Math.abs(Number(a.lineValue))-Math.abs(Number(b.lineValue));
      });
      if(candidates[0])selected.push(candidates[0]);
    }
  }
  return selected;
}

export function updateEloRatings({homeRating,awayRating,homeScore,awayScore,kFactor=24,homeAdvantage=65}){
  if(![homeRating,awayRating,homeScore,awayScore,kFactor,homeAdvantage].every(Number.isFinite)||
     homeScore<0||awayScore<0||kFactor<=0)
    throw new TypeError("INTERNAL_ELO_INPUT_INVALID");
  const expectedHome=1/(1+10**((awayRating-(homeRating+homeAdvantage))/400));
  const actualHome=homeScore>awayScore?1:homeScore<awayScore?0:0.5;
  const goalDifference=Math.abs(homeScore-awayScore);
  const marginMultiplier=goalDifference>1?Math.log1p(goalDifference)*2.2/(0.001*Math.abs(homeRating-awayRating)+2.2):1;
  const change=kFactor*marginMultiplier*(actualHome-expectedHome);
  return {homeRating:Number((homeRating+change).toFixed(4)),awayRating:Number((awayRating-change).toFixed(4)),expectedHome,change};
}


/**
 * Scores pre-match categorical forecasts against verified outcomes.
 * Brier is the multiclass sum of squared probability errors per fixture.
 * Calibration bins are one-vs-rest and must be interpreted with their counts.
 */
export function evaluateCategoricalForecasts(forecasts,{classes=["HOME","DRAW","AWAY"],binCount=10}={}){
  if(!Array.isArray(forecasts)||!forecasts.length||!Array.isArray(classes)||
     classes.length<2||new Set(classes).size!==classes.length||
     !Number.isSafeInteger(binCount)||binCount<2||binCount>20){
    throw new TypeError("INTERNAL_FORECAST_EVALUATION_INPUT_INVALID");
  }
  const totals=Object.fromEntries(classes.map(key=>[key,{count:0,predicted:0,observed:0,bins:Array.from({length:binCount},()=>({count:0,predicted:0,observed:0}))}]));
  let brier=0,logLoss=0,correct=0;
  for(const forecast of forecasts){
    const probabilities=forecast?.probabilities;
    const actual=String(forecast?.actual||"").toUpperCase();
    if(!probabilities||typeof probabilities!=="object"||!classes.includes(actual)){
      throw new TypeError("INTERNAL_FORECAST_EVALUATION_ROW_INVALID");
    }
    const values=classes.map(key=>Number(probabilities[key]));
    const sum=values.reduce((a,b)=>a+b,0);
    if(values.some(value=>!Number.isFinite(value)||value<=0||value>=1)||
       Math.abs(sum-1)>1e-6){
      throw new TypeError("INTERNAL_FORECAST_EVALUATION_PROBABILITY_INVALID");
    }
    const predictedClass=classes[values.indexOf(Math.max(...values))];
    if(predictedClass===actual)correct++;
    for(let i=0;i<classes.length;i++){
      const key=classes[i],probability=values[i],observed=key===actual?1:0;
      brier+=(probability-observed)**2;
      const bucket=Math.min(binCount-1,Math.floor(probability*binCount));
      const target=totals[key],bin=target.bins[bucket];
      target.count++;target.predicted+=probability;target.observed+=observed;
      bin.count++;bin.predicted+=probability;bin.observed+=observed;
    }
    logLoss-=Math.log(Math.max(1e-12,values[classes.indexOf(actual)]));
  }
  const count=forecasts.length;
  const calibration=Object.fromEntries(classes.map(key=>{
    const item=totals[key];
    return [key,{
      count:item.count,
      meanPredicted:item.predicted/count,
      observedRate:item.observed/count,
      bins:item.bins.filter(bin=>bin.count>0).map(bin=>({
        count:bin.count,meanPredicted:bin.predicted/bin.count,observedRate:bin.observed/bin.count
      }))
    }];
  }));
  return {
    count,
    multiclassBrier:brier/count,
    logLoss:logLoss/count,
    accuracy:correct/count,
    calibration
  };
}


/**
 * Evaluates Asian handicap and totals forecasts against verified scorelines.
 * Half wins/losses contribute half weight; pushes are excluded from decisive
 * probability scoring. This mirrors the weighted fair-probability convention
 * used by calculateAsianSettlementProbabilities.
 */
export function evaluateAsianMarketForecasts(forecasts){
  if(!Array.isArray(forecasts)||!forecasts.length)
    throw new TypeError("INTERNAL_ASIAN_EVALUATION_INPUT_INVALID");
  const totals={brier:0,logLoss:0,correct:0,weight:0,fixtures:0,pushes:0,
    fullWins:0,halfWins:0,halfLosses:0,fullLosses:0};
  for(const forecast of forecasts){
    const {marketCode,lineValue,homeScore,awayScore,selections}=forecast||{};
    const expectedSelections=marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"
      ?["HOME_HANDICAP","AWAY_HANDICAP"]
      :marketCode==="SOCCER_TOTALS_2WAY"?["OVER","UNDER"]:null;
    if(!expectedSelections||!Number.isInteger(homeScore)||!Number.isInteger(awayScore)||
       homeScore<0||awayScore<0||!Array.isArray(selections)||selections.length!==2||
       selections.some((item,index)=>item?.selectionCode!==expectedSelections[index])){
      throw new TypeError("INTERNAL_ASIAN_EVALUATION_ROW_INVALID");
    }
    const parts=splitQuarterLine(Number(lineValue));
    const statuses=[];
    for(const part of parts){
      if(marketCode==="SOCCER_ASIAN_HANDICAP_2WAY"){
        statuses.push([
          compareMargin(homeScore-awayScore+part),
          compareMargin(awayScore-homeScore-part)
        ]);
      }else{
        const over=compareMargin(homeScore+awayScore-part);
        statuses.push([over,invert(over)]);
      }
    }
    const outcomes=parts.length===1?statuses[0]:[
      combineSplit(statuses[0][0],statuses[1][0]),
      combineSplit(statuses[0][1],statuses[1][1])
    ];
    for(let index=0;index<2;index++){
      const selection=selections[index];
      const probability=Number(selection?.fairProbability);
      if(!Number.isFinite(probability)||probability<=0||probability>=1)
        throw new TypeError("INTERNAL_ASIAN_EVALUATION_PROBABILITY_INVALID");
      const outcome=outcomes[index];
      if(outcome==="PUSH"){totals.pushes++;continue;}
      const weight=outcome==="HALF_WON"||outcome==="HALF_LOST"?0.5:1;
      const target=outcome==="WON"||outcome==="HALF_WON"?1:0;
      totals.brier+=(probability-target)**2*weight;
      totals.logLoss+=-Math.log(target?probability:1-probability)*weight;
      if((probability>=0.5)===Boolean(target))totals.correct+=weight;
      totals.weight+=weight;
      if(outcome==="WON")totals.fullWins++;
      else if(outcome==="HALF_WON")totals.halfWins++;
      else if(outcome==="HALF_LOST")totals.halfLosses++;
      else if(outcome==="LOST")totals.fullLosses++;
    }
    totals.fixtures++;
  }
  if(!(totals.weight>0))
    throw new TypeError("INTERNAL_ASIAN_EVALUATION_NO_DECISIVE_OUTCOMES");
  return {
    fixtures:totals.fixtures,
    weightedSelections:totals.weight,
    brier:totals.brier/totals.weight,
    logLoss:totals.logLoss/totals.weight,
    accuracy:totals.correct/totals.weight,
    pushes:totals.pushes,
    fullWins:totals.fullWins,
    halfWins:totals.halfWins,
    halfLosses:totals.halfLosses,
    fullLosses:totals.fullLosses
  };
}


/**
 * Publication gate for markets whose model evidence is not yet sufficient.
 * Regular v1 may anchor a market while team history is sparse. Model-only FT
 * prices require at least three verified matches for both teams. HT's current
 * 45% FT scaling is uncalibrated and is never publishable without a valid
 * Regular v1 HT baseline; until an independent HT model is validated, that
 * forecast remains snapshot-only.
 */
export function shouldPublishInternalSoccerMarket({
  periodCode,marketCode,hasBaseline,homeMatches,awayMatches
}={}){
  const period=String(periodCode||"").toUpperCase();
  if(!["FT","HT"].includes(period))
    throw new TypeError("INTERNAL_MODEL_PUBLICATION_PERIOD_INVALID");
  if(period==="HT"&&marketCode!=="SOCCER_1X2_3WAY")return false;
  if(hasBaseline===true)return true;
  if(period==="HT")return false;
  const home=Number(homeMatches),away=Number(awayMatches);
  return Number.isSafeInteger(home)&&Number.isSafeInteger(away)&&home>=3&&away>=3;
}

/**
 * Replays the current verified result set in kickoff order.
 * This is required when a late result or a provider correction changes an
 * earlier fixture: Elo is path-dependent, so adjusting only that fixture
 * would leave every later rating stale.
 */
export function rebuildEloRatingsFromResults(rows) {
  if (!Array.isArray(rows)) throw new TypeError("INTERNAL_ELO_REPLAY_INPUT_INVALID");
  const ordered = [...rows].map(row => {
    const providerEventId = String(row?.provider_event_id ?? row?.providerEventId ?? "").trim();
    const homeTeamId = String(row?.home_team_id ?? row?.homeTeamId ?? "").trim();
    const awayTeamId = String(row?.away_team_id ?? row?.awayTeamId ?? "").trim();
    const homeScore = Number(row?.home_score ?? row?.homeScore);
    const awayScore = Number(row?.away_score ?? row?.awayScore);
    const scheduledAt = Date.parse(String(row?.scheduled_at ?? row?.scheduledAt ?? ""));
    if (!providerEventId || !homeTeamId || !awayTeamId || homeTeamId === awayTeamId ||
        !Number.isSafeInteger(homeScore) || !Number.isSafeInteger(awayScore) ||
        homeScore < 0 || awayScore < 0 || !Number.isFinite(scheduledAt)) {
      throw new TypeError("INTERNAL_ELO_REPLAY_ROW_INVALID");
    }
    return { providerEventId, homeTeamId, awayTeamId, homeScore, awayScore, scheduledAt };
  }).sort((a, b) => a.scheduledAt - b.scheduledAt ||
    a.providerEventId.localeCompare(b.providerEventId));

  const seenEvents = new Set();
  const ratings = new Map();
  const replayedResults = [];
  const ratingFor = teamId => ratings.get(teamId) || {
    eloRating: 1500, matchesPlayed: 0, goalsFor: 0, goalsAgainst: 0
  };

  for (const row of ordered) {
    if (seenEvents.has(row.providerEventId)) {
      throw new TypeError("INTERNAL_ELO_REPLAY_DUPLICATE_EVENT");
    }
    seenEvents.add(row.providerEventId);
    const home = ratingFor(row.homeTeamId);
    const away = ratingFor(row.awayTeamId);
    const updated = updateEloRatings({
      homeRating: home.eloRating,
      awayRating: away.eloRating,
      homeScore: row.homeScore,
      awayScore: row.awayScore
    });
    replayedResults.push({
      providerEventId: row.providerEventId,
      homeEloBefore: home.eloRating,
      awayEloBefore: away.eloRating
    });
    ratings.set(row.homeTeamId, {
      eloRating: updated.homeRating,
      matchesPlayed: home.matchesPlayed + 1,
      goalsFor: home.goalsFor + row.homeScore,
      goalsAgainst: home.goalsAgainst + row.awayScore
    });
    ratings.set(row.awayTeamId, {
      eloRating: updated.awayRating,
      matchesPlayed: away.matchesPlayed + 1,
      goalsFor: away.goalsFor + row.awayScore,
      goalsAgainst: away.goalsAgainst + row.homeScore
    });
  }

  return {
    ratings: [...ratings.entries()].map(([teamId, value]) => ({ teamId, ...value }))
      .sort((a, b) => a.teamId.localeCompare(b.teamId)),
    results: replayedResults
  };
}
