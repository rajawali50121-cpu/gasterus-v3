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
function normalizedPair(first){
  const a=roundProbability(first);
  return [a,Number((1-a).toFixed(8))];
}
export function calculateSoccerFairMarkets({
  homeRating=1500,awayRating=1500,
  homeMatches=0,awayMatches=0,
  homeGoalsFor=0,homeGoalsAgainst=0,
  awayGoalsFor=0,awayGoalsAgainst=0,
  homeAdvantage=65,homeGoalBaseline=1.45,awayGoalBaseline=1.15
}={}){
  const inputs=[homeRating,awayRating,homeAdvantage,homeGoalBaseline,awayGoalBaseline];
  if(!inputs.every(Number.isFinite)||homeGoalBaseline<=0||awayGoalBaseline<=0)
    throw new TypeError("INTERNAL_MODEL_INPUT_INVALID");
  const homeAttack=homeMatches>0?clamp(Math.sqrt((homeGoalsFor/homeMatches)/1.30),0.70,1.35):1;
  const homeDefence=homeMatches>0?clamp(Math.sqrt((homeGoalsAgainst/homeMatches)/1.30),0.70,1.35):1;
  const awayAttack=awayMatches>0?clamp(Math.sqrt((awayGoalsFor/awayMatches)/1.30),0.70,1.35):1;
  const awayDefence=awayMatches>0?clamp(Math.sqrt((awayGoalsAgainst/awayMatches)/1.30),0.70,1.35):1;
  const ratingDelta=homeRating-awayRating+homeAdvantage;
  const homeMean=clamp(homeGoalBaseline*Math.exp(clamp(ratingDelta/650,-0.45,0.45))*homeAttack*awayDefence,0.20,4.50);
  const awayMean=clamp(awayGoalBaseline*Math.exp(clamp(-ratingDelta/650,-0.45,0.45))*awayAttack*homeDefence,0.15,4.00);
  function distribution(scale=1){
    const home=poisson(homeMean*scale),away=poisson(awayMean*scale);
    const matrix=[];
    for(let h=0;h<=MAX_GOALS;h++)for(let a=0;a<=MAX_GOALS;a++)
      matrix.push({home:h,away:a,p:home[h]*away[a]});
    const homeWin=matrix.filter(x=>x.home>x.away).reduce((s,x)=>s+x.p,0);
    const draw=matrix.filter(x=>x.home===x.away).reduce((s,x)=>s+x.p,0);
    const awayWin=matrix.filter(x=>x.home<x.away).reduce((s,x)=>s+x.p,0);
    const total=homeWin+draw+awayWin;
    return {
      matrix,homeWin:homeWin/total,draw:draw/total,awayWin:awayWin/total,
      over:line=>matrix.filter(x=>x.home+x.away>line).reduce((s,x)=>s+x.p,0)/total,
      homeCover:line=>matrix.filter(x=>x.home+x.away>=0 && x.home-x.away+line>0).reduce((s,x)=>s+x.p,0)/total,
      awayCover:line=>matrix.filter(x=>x.home-x.away+line<0).reduce((s,x)=>s+x.p,0)/total,
      homeMean:homeMean*scale,awayMean:awayMean*scale
    };
  }
  const full=distribution(1),half=distribution(0.5);
  const markets=[];
  const add=(marketCode,periodCode,lineValue,selections)=>markets.push({marketCode,periodCode,lineValue,selections});
  add("SOCCER_1X2_3WAY","FT",null,[
    {selectionCode:"HOME",fairProbability:roundProbability(full.homeWin)},
    {selectionCode:"DRAW",fairProbability:roundProbability(full.draw)},
    {selectionCode:"AWAY",fairProbability:roundProbability(1-roundProbability(full.homeWin)-roundProbability(full.draw))}
  ]);
  add("SOCCER_1X2_3WAY","HT",null,[
    {selectionCode:"HOME",fairProbability:roundProbability(half.homeWin)},
    {selectionCode:"DRAW",fairProbability:roundProbability(half.draw)},
    {selectionCode:"AWAY",fairProbability:roundProbability(1-roundProbability(half.homeWin)-roundProbability(half.draw))}
  ]);
  for(const [period,model,lines] of [["FT",full,[1.5,2.5,3.5]],["HT",half,[0.5,1.5]]]){
    for(const line of lines){
      const over=roundProbability(model.over(line));
      const [pOver,pUnder]=normalizedPair(over);
      add("SOCCER_TOTALS_2WAY",period,line,[
        {selectionCode:"OVER",fairProbability:pOver},
        {selectionCode:"UNDER",fairProbability:pUnder}
      ]);
    }
  }
  for(const [period,model,lines] of [["FT",full,[-0.5,-1.5]],["HT",half,[-0.5]]]){
    for(const line of lines){
      const home=roundProbability(model.homeCover(-line));
      const [pHome,pAway]=normalizedPair(home);
      add("SOCCER_ASIAN_HANDICAP_2WAY",period,line,[
        {selectionCode:"HOME_HANDICAP",fairProbability:pHome},
        {selectionCode:"AWAY_HANDICAP",fairProbability:pAway}
      ]);
    }
  }
  return {
    expectedHomeGoals:Number(full.homeMean.toFixed(4)),
    expectedAwayGoals:Number(full.awayMean.toFixed(4)),
    markets
  };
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
