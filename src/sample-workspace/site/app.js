let count = 0
const button = document.getElementById('counter')
button.addEventListener('click', () => {
  count += 1
  button.textContent = `count: ${count}`
})
