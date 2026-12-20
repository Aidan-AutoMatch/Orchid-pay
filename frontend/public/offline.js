// A reload keeps the whole address, so a payment link that was opened offline still works afterwards.
const again = () => window.location.reload();
document.getElementById("retry").addEventListener("click", again);
window.addEventListener("online", again);
