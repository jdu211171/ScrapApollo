document.getElementById('downloadBtn').addEventListener('click', async () => {
    const statusText = document.getElementById('status');
    statusText.style.color = '#333';
    statusText.innerText = "Processing...";
  
    try {
      let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: scrapeFlights,
      }, (results) => {
        
        if (chrome.runtime.lastError) {
          statusText.style.color = 'red';
          statusText.innerText = "Error: " + chrome.runtime.lastError.message;
          return;
        }
        
        if (results && results[0] && results[0].result) {
          const flightData = results[0].result;
          
          if (flightData.length === 0) {
            statusText.style.color = 'red';
            statusText.innerText = "Error: No flights found. Are you on the correct page?";
            return;
          }
  
          // --- THE BULLETPROOF DOWNLOAD METHOD ---
          // 1. Convert data to a safe string instead of a memory blob
          const jsonString = JSON.stringify(flightData, null, 2);
          const encodedData = encodeURIComponent(jsonString);
          const dataUri = 'data:application/json;charset=utf-8,' + encodedData;
          
          // 2. Create an invisible HTML link, click it, and remove it
          const downloadLink = document.createElement('a');
          downloadLink.href = dataUri;
          downloadLink.download = 'flight_options.json';
          
          document.body.appendChild(downloadLink);
          downloadLink.click();
          document.body.removeChild(downloadLink);
          // ---------------------------------------
          
          statusText.style.color = 'green';
          statusText.innerText = "Download Complete!";

        } else {
           statusText.style.color = 'red';
           statusText.innerText = "Scraping failed for an unknown reason.";
        }
      });
    } catch (err) {
      statusText.style.color = 'red';
      statusText.innerText = "Error: " + err.message;
    }
  });
  
  // This function runs INSIDE the webpage
  function scrapeFlights() {
    const extractedFlights = [];
    const flightDivs = document.querySelectorAll('div[id^="divoption_"]');
  
    flightDivs.forEach(div => {
      try {
        const optionId = div.id;
    
        const baseFareEl = div.querySelector('input[name="AdultFare"]');
        const taxEl = div.querySelector('input[name="AdultTax"]');
        const currencyEl = div.querySelector('input[name="currency"]');
        const offerIdEl = div.querySelector('input[name="offer_id"]');
        const fareSourceIdEl = div.querySelector('input[name="fare_source_id"]');
        const formEl = div.querySelector('form[id^="option_"]');
        
        const baseFare = baseFareEl ? parseFloat(baseFareEl.value) : 0;
        const taxes = taxEl ? parseFloat(taxEl.value) : 0;
        const currency = currencyEl ? currencyEl.value : 'USD';
        const totalAfterTax = (baseFare + taxes).toFixed(2);
        const offerId = offerIdEl ? offerIdEl.value : 'N/A';
        const fareSourceId = fareSourceIdEl ? fareSourceIdEl.value : 'N/A';
        const bookingAction = formEl ? formEl.getAttribute('action') : 'N/A';
    
        const brandedOptions = [];
        const brandCells = div.querySelectorAll('td[id^="tdFFO"]');
        brandCells.forEach(cell => {
            const nameEl = cell.querySelector('a');
            const priceEl = cell.querySelector('.small_price');
            if (nameEl && priceEl) {
                brandedOptions.push({
                    tierName: nameEl.innerText.trim(),
                    price: priceEl.innerText.trim()
                });
            }
        });
    
        const segments = [];
        const rows = div.querySelectorAll('tr');
        rows.forEach(row => {
            const cabinCell = row.querySelector('td[id^="cN_"]');
            if (cabinCell) {
                const route = row.querySelector('.grid_cell_navigation').innerText.trim().replace(/\n/g, ' ');
                const cabin = cabinCell.innerText.trim();
                
                const cells = Array.from(row.querySelectorAll('td'));
                const cellTexts = cells.map(c => c.innerText.trim()).filter(t => t !== '');
                
                const dates = cellTexts.filter(t => /\d{2}\/\d{2}\/\d{4}/.test(t));
                const times = cellTexts.filter(t => /\d{1,2}:\d{2}[ap]m/i.test(t));
                const flightNum = cellTexts.find(t => /^[A-Z0-9]{2}\d{2,4}$/.test(t)) || '';
    
                segments.push({
                    route: route,
                    flightNumber: flightNum,
                    cabin: cabin,
                    departure: `${dates[0] || ''} ${times[0] || ''}`.trim(),
                    arrival: `${dates[1] || dates[0] || ''} ${times[1] || ''}`.trim()
                });
            }
        });
    
        extractedFlights.push({
          optionId: optionId,
          bookingData: { offerId: offerId, fareSourceId: fareSourceId, bookingEndpoint: bookingAction },
          currency: currency,
          financials: { baseFare: baseFare, taxes: taxes, totalPriceAfterTax: parseFloat(totalAfterTax) },
          flexibilityOptions: brandedOptions,
          segments: segments
        });
      } catch (innerError) {
        console.error("Error scraping an individual flight option:", innerError);
      }
    });
  
    return extractedFlights;
  }