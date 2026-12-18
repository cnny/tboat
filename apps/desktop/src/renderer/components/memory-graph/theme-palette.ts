// Pigments are assigned per topic, including topics in the same project.
// Keep the untagged bucket neutral in every skin.
const light = ['#087e78', '#496bc8', '#c66242', '#8862b1', '#b2801c', '#4186a4', '#b25378', '#67883b']
const dark = ['#44d8bf', '#8daaff', '#ff9378', '#c99afd', '#f8c35d', '#67cef0', '#fa8eb6', '#b1d976']

export function topicColor(index: number, isDark: boolean): string {
  if (index < 0) return isDark ? '#a4acb5' : '#78828c'
  const colors = isDark ? dark : light
  return colors[index % colors.length]
}
