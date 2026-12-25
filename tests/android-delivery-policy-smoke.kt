import com.adamaste.buhguy.bankcollector.delivery.DeliveryDecision
import com.adamaste.buhguy.bankcollector.delivery.deliveryDecision

fun main() {
    check(deliveryDecision(503, false, "unavailable", "BANK_INTAKE_PAUSED") == DeliveryDecision.Retry)
    check(deliveryDecision(503, false, "created") == DeliveryDecision.Retry)
    check(deliveryDecision(422, false, "rejected", "BEFORE_BANK_START") is DeliveryDecision.PermanentlyRejected)
    println("ANDROID_DELIVERY_POLICY_SYNTHETIC_PASS")
}
