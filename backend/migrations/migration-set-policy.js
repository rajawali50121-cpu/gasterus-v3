export function findAppliedMigrationsWithoutSource(sourceFiles,appliedVersions) {
  const known=new Set(sourceFiles.map(value=>String(value)));
  return [...new Set(appliedVersions.map(value=>String(value)).filter(value=>!known.has(value)))].sort();
}
