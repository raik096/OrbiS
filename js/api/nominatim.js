/**
 * OrbiS — Nominatim API Client
 * Uses OpenStreetMap's Nominatim service for reverse geocoding.
 */

class NominatimAPI {
  /**
   * Get city or neighborhood name from coordinates
   * @param {number} lat - Latitude
   * @param {number} lon - Longitude
   * @returns {Promise<string|null>} The name of the city, town, or neighborhood
   */
  async getCityFromCoordinates(lat, lon) {
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10`;
      
      const response = await fetch(url, {
        headers: {
          'Accept-Language': 'it',
          'User-Agent': 'OrbiS-TourGuideApp/1.0'
        }
      });
      
      if (!response.ok) return null;
      
      const data = await response.json();
      
      if (data && data.address) {
        // Try to get the most relevant local name
        return data.address.city || 
               data.address.town || 
               data.address.village || 
               data.address.municipality || 
               data.address.county || 
               null;
      }
      return null;
    } catch (error) {
      console.error('Nominatim reverse geocoding failed:', error);
      return null;
    }
  }
}

export default NominatimAPI;
