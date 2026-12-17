import '../pricebook/data/pricebook_repository.dart' show formatPrice;

/// Shown to office roles wherever a part or change request has no price.
const kNotPricedYet = 'Not priced yet';

/// A missing price is not a zero price: only null reads as unpriced, so a
/// real 0 still shows as money. Office-only; technicians get no price UI.
String jobPriceLabel(int? minor, String currency) =>
    minor == null ? kNotPricedYet : formatPrice(minor, currency);
